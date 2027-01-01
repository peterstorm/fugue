// service.test.ts — end-to-end HITL durable-requeue loop (ADR-0060).
//
// Exercises the REAL framework resumable kernel (`runResumableDagJob`,
// suspend/resume) through the host HITL service, with in-memory fakes for the
// run-store, run-queue, decision-store, and notifier. Proves the whole loop:
//
//   startRun -> worker runs -> gate has no decision -> PARK (suspended) + notify
//            -> approval records decision + re-enqueue
//            -> worker resumes from checkpoint -> COMPLETE
//
// and the key invariants: the gated node does not re-run on resume; re-parking
// does not re-notify; reject settles the run failed.

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  ok,
  err,
  frameworkError,
  toJson,
  runResumableDagJob,
  defineDag,
  runId as mkRunId,
  DAG_INPUT,
  NoopObserver,
  nonEmptyString,
  asReviewWindowMs,
} from "@fuguejs/framework";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import type {
  DagId,
  RunId,
  NodeId,
  HumanAction,
  DagDef,
  NodeContext,
  NodeDef,
  FrameworkError,
  RunId as RunIdT,
  Result,
  ReviewWindowMs,
} from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { LogPort } from "../../ports.js";
import { markTeam } from "../../domain/auth.js";
import type { AuthIdentity, AgentClientId } from "../../domain/auth.js";
import { parseEntraObjectId, parseEntraPrincipal } from "../../domain/entra-guid.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import { parseReviewOpening, parseTeamsActivityId, tryRunTimestampMs } from "../types.js";
import type {
  DecisionGate,
  TeamsClicker,
  HitlDecision,
  HttpApproverRef,
  RunRecord,
  RunNotification,
  ReviewNotification,
  ReviewOpening,
  RunFailedNotice,
} from "../types.js";
import { tenantId } from "../../domain/tenant.js";
import type { TenantId } from "../../domain/tenant.js";
import type { RunStatusUpdate, WorkerStatusUpdate } from "../run-status.js";
import type {
  RunStorePort,
  RunQueuePort,
  DecisionStorePort,
  HumanReviewNotifierPort,
  RunExecutorPort,
  RunExecOutcome,
  RunExecutionRequest,
  RunLease,
} from "../ports.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../adapters/run-store.js";
import { createHitlRunService } from "../service.js";
import type { HitlRunService } from "../service.js";
import { readReview } from "../review.js";
import type { ReviewReader } from "../review.js";
import type { GateReview } from "../run-service-contract.js";
import { createRedisDecisionStore } from "../adapters/decision-store.js";
import { createInMemoryHitlRedis } from "../adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import { openDelegationWindow } from "../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../domain/__tests__/fixtures/custody-seconds.js";
import type { DurationMs } from "../../domain/primitives.js";
import type { EstablishmentRefusal, RunAuthority } from "../../domain/run-authority-contract.js";
import type { EstablishForRecordFailure } from "../../domain/delegated-custody-contract.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { admittedOf } from "../../domain/__tests__/fixtures/admitted-run.js";
import { unwrap } from "./fixtures/identity-generators.js";
import { delegatedAccessOf } from "./fixtures/delegated-access.js";
import { collectLogs } from "../../adapters/__tests__/fixtures/log-capture.js";
import { BINDING_RUN_AUTHORITY } from "./fixtures/run-authority-owner.js";
import type { HitlRunAuthority } from "./fixtures/run-authority-owner.js";

// ---------------------------------------------------------------------------
// In-memory fakes
// ---------------------------------------------------------------------------

const inMemoryRunStore = () => {
  const leases = createInMemoryRunLeaseAuthority();
  const port = createInMemoryRunStore(leases, () => 1_000);
  return {
    port,
    runs: port._runs as Map<string, RunRecord>,
    active: port._active as Set<string>,
    acquireLease: (runId: RunId, ownerToken = "test-owner"): RunLease =>
      leases.acquire(runId, ownerToken),
  };
};

const NEVER_HELD: Pick<RunQueuePort, "isHeld"> = { isHeld: async () => ok(false) };

/** A queue whose processor is set by the service consumer; drains FIFO. */
const inMemoryRunQueue = (acquireLease: (runId: RunId) => RunLease) => {
  const pending: RunId[] = [];
  let processor: ((lease: RunLease) => Promise<Result<void, HostError>>) | null = null;
  const port: RunQueuePort = {
    ...NEVER_HELD,
    async enqueue(runId) {
      pending.push(runId);
      return ok(undefined);
    },
  };
  const setProcessor = (p: (lease: RunLease) => Promise<Result<void, HostError>>) => { processor = p; };
  /** Process every queued run (and any enqueued during processing) to completion. */
  const drain = async (): Promise<void> => {
    if (!processor) throw new Error("no processor set");
    while (pending.length > 0) {
      const runId = pending.shift()!;
      await processor(acquireLease(runId));
    }
  };
  return { port, setProcessor, drain, pending };
};

/** The production store over in-memory Redis, with the decisions it holds and the gates it cleared, by `runId:nodeId`. */
const inMemoryDecisionStore = () => {
  const store = createRedisDecisionStore(createInMemoryHitlRedis().redis, TENANT, { ttlSec: 3_600 });
  const decisions = new Map<string, HitlDecision>();
  // `clears` counts gate resolutions (decision consumed): the hook's
  // `onDecisionConsumed` clears the gate once the post-gate checkpoint is durable.
  const clears: string[] = [];
  const key = (runId: RunId, nodeId: NodeId) => `${runId}:${nodeId}`;
  const port: DecisionStorePort = {
    ...store,
    async resolvePending(runId, nodeId, decision, opening) {
      const resolved = await store.resolvePending(runId, nodeId, decision, opening);
      if (resolved.ok && resolved.value.kind === "accepted") decisions.set(key(runId, nodeId), decision);
      return resolved;
    },
    async clear(runId, nodeId) {
      clears.push(key(runId, nodeId));
      decisions.delete(key(runId, nodeId));
      return store.clear(runId, nodeId);
    },
  };
  return { port, decisions, clears };
};

/** A review request, for a test whose run neither parks for re-authorization nor fails after review. */
const asReview = (n: RunNotification): ReviewNotification => {
  if (n.kind !== "review") throw new Error(`unexpected ${n.kind} notice`);
  return n;
};

const recordingNotifier = () => {
  const sent: ReviewNotification[] = [];
  const failed: RunFailedNotice[] = [];
  const port: HumanReviewNotifierPort = {
    async notify(n) {
      if (n.kind === "run-failed") failed.push(n);
      else sent.push(asReview(n));
      return ok(undefined);
    },
  };
  return { port, sent, failed };
};

// ---------------------------------------------------------------------------
// A REAL executor over runResumableDagJob (single test DAG)
// ---------------------------------------------------------------------------

const noopRun = async (_i: unknown, _c: NodeContext) => ok(undefined as unknown);

const makeNode = (id: string, overrides: Partial<NodeDef<unknown, unknown>> = {}): NodeDef<unknown, unknown> => ({
  // @ts-expect-error — branded id test fixture
  id,
  kind: "transform",
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: noopRun as never,
  requires: [],
  sideEffects: { kind: "none" },
  confidence: { mode: "none" },
  ...overrides,
});

const makeCtx = (): NodeContext => ({
  runId: "ctx-run" as RunIdT,
  dagId: "test-dag" as DagId,
  observer: new NoopObserver(),
  tracer: { withSpan: <T,>(_n: string, _t: string, fn: () => Promise<T>) => fn() },
  judgeLlm: null,
  cache: null,
  prompts: null,
  llm: null,
  http: null,
  clock: null,
  budget: null,
  logger: { warn: () => {}, error: () => {} },
});

/** RunExecutor backed by the real framework kernel for one DAG. */
const realExecutor = (dag: DagDef, reviewDeadline: { readonly decideWithinMs?: ReviewWindowMs } = {}): RunExecutorPort => ({
  async seedCheckpoint(_dagId, input) {
    const compiled = compileDagToMachine(dag, input);
    if (!compiled.ok) return err({ kind: "internal-invariant-violated", message: "compile failed", context: {} });
    const persisted = persistDagContext(compiled.value.initialContext, dag, null);
    return ok(toJson({ state: compiled.value.initialState, context: persisted }));
  },
  async run(req: RunExecutionRequest): Promise<Result<RunExecOutcome, HostError>> {
    try {
      const startedJob = await req.job.startSlice(30_000);
      if (!startedJob.ok) return startedJob;
      const outcome = await runResumableDagJob<unknown, unknown>(dag, req.input, makeCtx(), {
        jobLike: startedJob.value,
        onHumanReview: req.onHumanReview,
        onDecisionConsumed: req.onDecisionConsumed,
      });
      if (outcome.kind === "suspended") {
        return ok({ kind: "suspended", nodeId: outcome.nodeId, prompt: nonEmptyString(outcome.prompt), ...reviewDeadline });
      }
      if (outcome.kind === "completed") return ok({ kind: "completed", output: outcome.output });
      throw new Error("the test DAGs pass no park predicate, so no slice parks");
    } catch (e) {
      const fe = (e as { cause?: FrameworkError }).cause;
      const error: FrameworkError = fe ?? {
        kind: "node-crash",
        retriability: "non-retriable",
        nodeId: "__executor__" as NodeId,
        message: e instanceof Error ? e.message : String(e),
      };
      return ok({ kind: "failed", error });
    }
  },
});


// ---------------------------------------------------------------------------
// The route's half of a start, and the run-authority owner's
// ---------------------------------------------------------------------------

type HitlRunServiceDeps = Parameters<typeof createHitlRunService>[0];

const RUN_TTL: DurationMs = durationOfSeconds(3_600);

/**
 * What a test builds a service from: the service's deps, with the route's
 * run-id source in place of the owner, and the run-authority owner optional
 * (the shared binding one unless a test says otherwise).
 */
type TestServiceDeps = Omit<HitlRunServiceDeps, "runAuthority" | "runTtl" | "audit"> & {
  /** Where audit records go; discarded unless a test reads them. */
  readonly audit?: LogPort;
  readonly newRunId: () => RunId;
  readonly runAuthority?: HitlRunAuthority;
};

/** The admin over HTTP: the identity every `decide` is made as unless told otherwise, and the approver it names. */
const ADMIN_IDENTITY: AuthIdentity = { kind: "admin" };
const ADMIN: HttpApproverRef = { kind: "admin" };
/** The owning team's own credential. */
const ALICE_IDENTITY: AuthIdentity = { kind: "team", team: markTeam("test-team"), label: "token:test-team" };
const ALICE: HttpApproverRef = { kind: "team", team: markTeam("test-team") };
/** A second approver the owning team admits: a realm user who is one of its members. */
const BOB_SUB = unwrap(parseRealmSubject("bob"));
const BOB_ENTRA = unwrap(parseEntraPrincipal({ oid: "0b0b0b0b-0000-4000-8000-00000000000b", tid: "0c0c0c0c-0000-4000-8000-00000000000c" }));
const BOB_IDENTITY: AuthIdentity = { kind: "user", sub: BOB_SUB, azp: "frontend", entra: BOB_ENTRA, canRunDag: (team) => team === markTeam("test-team") };
const BOB: HttpApproverRef = { kind: "realm-user", realmSub: BOB_SUB, entra: BOB_ENTRA };
/** Another team's credential: the owning team does not admit it. */
const OUTSIDER_IDENTITY: AuthIdentity = { kind: "team", team: markTeam("other-team"), label: "token:other-team" };
const OUTSIDER: HttpApproverRef = { kind: "team", team: markTeam("other-team") };
/** A Teams clicker the approver-team map resolves to a member of the owning team, and the card they click. */
const MEMBER_OID = unwrap(parseEntraObjectId("0d0d0d0d-0000-4000-8000-00000000000d"));
const MEMBER_CLICKER: TeamsClicker = { kind: "teams-approver", aadObjectId: MEMBER_OID, canRunDag: (team) => team === markTeam("test-team") };
const ACTIVITY = unwrap(parseTeamsActivityId("f:activity-1"));
const REVIEW_CARD: DecisionGate = { kind: "named", nodeId: "review" as NodeId };

/**
 * The service as the route and the bot drive it: `start` admits the admin's
 * run under the next id, then calls startRun; `decide` is an attempt at a
 * card's gate, by the admin over HTTP unless another identity is named.
 */
type TestService = HitlRunService & {
  readonly start: (input?: unknown) => ReturnType<HitlRunService["startRun"]>;
  readonly decide: (runId: RunId, nodeId: NodeId, action: HumanAction, identity?: AuthIdentity) => ReturnType<HitlRunService["recordApproval"]>;
};

const SILENT_LOG: LogPort = { info: () => {}, warn: () => {}, error: () => {} };

const createTestService = ({ newRunId, runAuthority, audit = SILENT_LOG, ...deps }: TestServiceDeps): TestService => {
  const service = createHitlRunService({
    ...deps,
    audit,
    runAuthority: runAuthority ?? BINDING_RUN_AUTHORITY,
    runTtl: RUN_TTL,
  });
  return {
    ...service,
    // The route's half: the admin's run of the test DAG under the next id, admitted unbrokered.
    start: (input = null) => service.startRun(admittedOf({ id: "test-dag" as DagId, team: OWNER_TEAM }, newRunId()), input),
    decide: (runId, nodeId, action, identity = ADMIN_IDENTITY) =>
      service.recordApproval(runId, { channel: "http", identity, gate: { kind: "named", nodeId }, action }),
  };
};

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

const OWNER_TEAM = markTeam("test-team");
const THROWING_ERROR_LOGGER: LogPort = {
  info: () => {},
  warn: () => {},
  error: () => { throw new Error("logger transport failed"); },
};

// The worker's bound tenant — names the `tenant-over-quota` error the
// maxQueuedRuns gate returns (ADR-0074). The service requires it.
const TENANT: TenantId = (() => {
  const t = tenantId("acme-prod");
  if (!t.ok) throw new Error("bad test tenant");
  return t.value;
})();

const setup = (dag: DagDef, extra: { readonly logger?: LogPort; readonly audit?: LogPort; readonly executor?: RunExecutorPort; readonly clock?: () => number } = {}) => {
  const store = inMemoryRunStore();
  const queue = inMemoryRunQueue(store.acquireLease);
  const dec = inMemoryDecisionStore();
  const notif = recordingNotifier();
  let counter = 0;
  const service = createTestService({
    runStore: store.port,
    runQueue: queue.port,
    decisions: dec.port,
    tenant: TENANT,
    notifier: notif.port,
    executor: realExecutor(dag),
    clock: () => 1_000,
    newRunId: () => mkRunId(`run-${++counter}`),
    ...extra,
  });
  queue.setProcessor(service.processRun);
  return { service, store, queue, dec, notif };
};


const AWAITING_REAUTHORIZATION: RunStatusUpdate = {
  kind: "awaiting-reauthorization",
  nodeId: "only" as NodeId,
  capability: "msgraph:sites.read",
  reason: "refused",
};

/**
 * A delegated run's authority whose re-authorization window is open at the
 * service clock (1 000 ms): its run deadline an hour later. Only a
 * user-delegated run can be re-authorized, so only its park stays open; one
 * parked with any other authority, or past its deadline, is expired by the
 * next wake (reauthorize-run.test.ts).
 */
const DELEGATED_OPEN: RunAuthority = {
  kind: "user-delegated",
  agentClientId: "agent-parked" as AgentClientId,
  initiator: { realmSub: BOB_SUB, entra: BOB_ENTRA },
  access: delegatedAccessOf(AWAITING_REAUTHORIZATION.capability, AWAITING_REAUTHORIZATION.nodeId),
  delegation: openDelegationWindow(epochMsOf(1_000), durationOfSeconds(3_600), unwrap(parseCustodySeconds(3_600, 3_600))),
};

/**
 * Park an accepted delegated run awaiting re-authorization, its window open,
 * through the store's real LC-2 writes (queued → running → awaiting), as the
 * executor's parked outcome settles it. Returns the lease it used.
 */
const parkAwaitingReauthorization = async (store: ReturnType<typeof inMemoryRunStore>, runId: RunId): Promise<RunLease> => {
  const accepted = store.runs.get(runId);
  if (accepted === undefined) throw new Error("park an accepted run");
  store.runs.set(runId, { ...accepted, authority: DELEGATED_OPEN });
  const lease = store.acquireLease(runId, "parking-worker");
  const running = await store.port.setStatus(lease, { kind: "running" });
  const parked = await store.port.setStatus(lease, AWAITING_REAUTHORIZATION);
  if (!running.ok || !parked.ok) throw new Error("could not park the run awaiting re-authorization");
  return lease;
};

const startRunOrThrow = async (
  service: TestService,
  input: unknown = null,
): Promise<RunId> => {
  const started = await service.start(input);
  if (!started.ok) throw new Error(`startRun failed: ${started.error.kind}`);
  return started.value.runId;
};

// draft (no review) -> review (humanReview) ; output = review
const twoWaveDag = (drafts: { onDraft?: () => void; onReview?: () => void } = {}): DagDef =>
  defineDag({
    id: "test-dag",
    nodes: {
      draft: makeNode("draft", { run: async () => { drafts.onDraft?.(); return ok("draft-out"); } }),
      review: makeNode("review", {
        humanReview: { prompt: nonEmptyString("Approve the draft?") },
        run: async () => { drafts.onReview?.(); return ok("review-out"); },
      }),
    },
    edges: [{ from: DAG_INPUT, to: "draft" }, { from: "draft", to: "review" }],
    outputNodeId: "review",
  });

// Single ungated node — completes in one processRun slice (no human gate).
const oneNodeDag = (): DagDef =>
  defineDag({
    id: "test-dag",
    nodes: { only: makeNode("only", { run: async () => ok("done") }) },
    edges: [{ from: DAG_INPUT, to: "only" }],
    outputNodeId: "only",
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("HITL run service (ADR-0060) — durable requeue loop", () => {
  it("startRun → park → approve → resume → complete (gated node runs once)", async () => {
    let draftRuns = 0;
    let reviewRuns = 0;
    const dag = twoWaveDag({ onDraft: () => { draftRuns++; }, onReview: () => { reviewRuns++; } });
    const { service, store, queue, notif } = setup(dag);

    // 1. start → queued
    const runId = await startRunOrThrow(service, { x: 1 });
    expect(store.runs.get(runId)?.status.kind).toBe("queued");
    expect(store.runs.get(runId)?.ownerTeam).toBe(OWNER_TEAM);

    // 2. worker processes → parks at the review gate, notifies once
    await queue.drain();
    const parked = store.runs.get(runId)!;
    expect(parked.status.kind).toBe("suspended");
    if (parked.status.kind === "suspended") {
      expect(parked.status.nodeId).toBe("review" as NodeId);
      expect(parked.status.prompt).toBe(nonEmptyString("Approve the draft?"));
    }
    expect(notif.sent).toHaveLength(1);
    expect(notif.sent[0]!.nodeId).toBe("review" as NodeId);
    expect(notif.sent[0]!.ownerTeam).toBe(OWNER_TEAM);
    // The reviewer sees the GATED node's output (what's under review).
    expect(notif.sent[0]!.output).toBe("review-out");

    // 3. approval → records decision + re-enqueues
    const decided = await service.decide(runId, "review" as NodeId, { kind: "approve" });
    expect(decided.ok).toBe(true);

    // 4. worker resumes → completes with the review node's output
    await queue.drain();
    const done = store.runs.get(runId)!;
    expect(done.status.kind).toBe("completed");
    if (done.status.kind === "completed") expect(done.status.output).toBe("review-out");

    // Invariants: each node ran exactly once — resume re-dispatches the HOOK,
    // not the upstream nodes; and the gate notified exactly once.
    expect(draftRuns).toBe(1);
    expect(reviewRuns).toBe(1);
    expect(notif.sent).toHaveLength(1);
  });

  it("a wake that brings no decision leaves the parked run as it is", async () => {
    const { service, store, queue, notif } = setup(twoWaveDag());
    const runId = await startRunOrThrow(service);
    await queue.drain();
    const parked = structuredClone(store.runs.get(runId)!);
    const statuses: string[] = [];
    const { setStatus } = store.port;
    store.port.setStatus = async (lease, status) => {
      statuses.push(status.kind);
      return setStatus(lease, status);
    };

    await queue.port.enqueue(runId);
    await queue.drain();

    // Never `running` in between: an approval naming no gate would be refused then (409).
    expect(statuses).toEqual([]);
    expect(store.runs.get(runId)).toEqual(parked);
    expect(notif.sent).toHaveLength(1);

    await service.decide(runId, "review" as NodeId, { kind: "approve" });
    await queue.drain();
    expect(store.runs.get(runId)!.status.kind).toBe("completed");
  });

  it.each([
    ["Redis is away: the wake is retried and the run stays parked", { kind: "redis-unavailable", operation: "GET decision" }, false, "suspended"],
    ["the stored decision is corrupt: the gate runs and reports it", { kind: "internal-invariant-violated", message: "corrupt decision", context: {} }, true, "failed"],
  ] as const)("a wake whose decision cannot be read, %s", async (_why, error, settled, status) => {
    const { service, store, dec } = setup(twoWaveDag());
    const runId = await startRunOrThrow(service);
    expect((await service.processRun(store.acquireLease(runId))).ok).toBe(true);
    dec.port.getDecision = async () => err(error);

    expect((await service.processRun(store.acquireLease(runId))).ok).toBe(settled);
    expect(store.runs.get(runId)!.status.kind).toBe(status);
  });

  it("a slice that stopped after it asked for the review parks again without asking twice", async () => {
    const { service, store, queue, notif } = setup(twoWaveDag());
    const runId = await startRunOrThrow(service);
    await queue.drain();
    await store.port.setStatus(store.acquireLease(runId), { kind: "running" });

    await queue.port.enqueue(runId);
    await queue.drain();

    expect(store.runs.get(runId)!.status.kind).toBe("suspended");
    expect(notif.sent).toHaveLength(1);
  });

  it("approve-with-edit on resume completes with the edited output", async () => {
    const dag = twoWaveDag();
    const { service, store, queue } = setup(dag);

    const runId = await startRunOrThrow(service);

    await queue.drain();
    await service.decide(runId, "review" as NodeId, { kind: "approve-with-edit", newOutput: "edited!" });
    await queue.drain();

    const done = store.runs.get(runId)!;
    expect(done.status.kind).toBe("completed");
    if (done.status.kind === "completed") expect(done.status.output).toBe("edited!");
  });

  it("reject on resume settles the run failed", async () => {
    const dag = twoWaveDag();
    const { service, store, queue, notif } = setup(dag);

    const runId = await startRunOrThrow(service);

    await queue.drain();
    await service.decide(runId, "review" as NodeId, { kind: "reject", reason: "not good enough" });
    await queue.drain();

    const done = store.runs.get(runId)!;
    expect(done.status.kind).toBe("failed");
    if (done.status.kind === "failed") expect(done.status.error.kind).toBe("rejected");
    // Whoever rejected it knows: no failure notice (ADR-0131).
    expect(notif.failed).toEqual([]);
  });

  it("terminalizes the run when consumed-decision cleanup fails", async () => {
    const dag = twoWaveDag();
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const baseDecisions = inMemoryDecisionStore();
    const decisions: DecisionStorePort = {
      ...baseDecisions.port,
      async clear() { return err({ kind: "redis-unavailable", operation: "DEL decision" }); },
    };
    const service = createTestService({
      runStore: store.port,
      runQueue: queue.port,
      decisions,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(dag),
      clock: () => 1_000,
      newRunId: () => mkRunId("cleanup-failure-run"),
    });
    queue.setProcessor(service.processRun);

    const runId = await startRunOrThrow(service);
    await queue.drain();
    await service.decide(runId, "review" as NodeId, { kind: "approve" });
    await queue.drain();

    const persisted = store.runs.get(runId);
    expect(persisted?.status.kind).toBe("failed");
    expect(store.active.has(runId)).toBe(false);
    expect(baseDecisions.decisions.has(`${runId}:review`)).toBe(true);
  });

  it("maps a throwing startRun clock into the typed HostError channel", async () => {
    const store = inMemoryRunStore();
    const service = createTestService({
      runStore: store.port,
      runQueue: inMemoryRunQueue(store.acquireLease).port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => { throw new Error("clock unavailable"); },
      newRunId: () => mkRunId("throwing-clock-run"),
    });

    const result = await service.start();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      if (result.error.kind === "internal-invariant-violated") {
        expect(result.error.message).toContain("clock unavailable");
        expect(result.error.context).toEqual({ error: "clock unavailable" });
      }
    }
    expect(store.runs.size).toBe(0);
  });

  it("AS-043: an attempt for an unknown run is answered run-unknown, writes nothing and wakes nothing", async () => {
    const dag = twoWaveDag();
    const { service, dec, queue } = setup(dag);
    const res = await service.decide(mkRunId("nope"), "review" as NodeId, { kind: "approve" });
    expect(res).toEqual(ok({ outcome: "run-unknown" }));
    expect(dec.decisions.size).toBe(0);
    expect(queue.pending).toHaveLength(0);
  });

  it("AS-043: an attempt at a gate the run is not parked at is not-pending (a stale card never resolves the current gate)", async () => {
    const dag = twoWaveDag();
    const { service, store, queue } = setup(dag);

    const runId = await startRunOrThrow(service);

    // The run is `queued` (worker hasn't run) — nothing to decide yet.
    const tooEarly = await service.decide(runId, "review" as NodeId, { kind: "approve" });
    expect(tooEarly.ok && tooEarly.value.outcome).toBe("not-pending");

    // Parked at `review` — a decision aimed at a DIFFERENT gate is refused too,
    // so a stale card for an earlier gate can't auto-resolve the current one.
    await queue.drain();
    expect(store.runs.get(runId)!.status.kind).toBe("suspended");
    const wrongGate = await service.decide(runId, "draft" as NodeId, { kind: "approve" });
    expect(wrongGate.ok && wrongGate.value.outcome).toBe("not-pending");
    expect(queue.pending).toHaveLength(0);

    // The decision for the CURRENT gate still resolves the run.
    const onGate = await service.decide(runId, "review" as NodeId, { kind: "approve" });
    expect(onGate.ok && onGate.value.outcome).toBe("accepted");
    expect(queue.pending).toEqual([runId]);
  });

  it("AS-043: an HTTP approval of the run's current gate resolves the gate it is suspended at, and none while it is not", async () => {
    const dag = twoWaveDag();
    const { service, queue, dec } = setup(dag);
    const runId = await startRunOrThrow(service);
    const current = (identity: AuthIdentity) =>
      service.recordApproval(runId, { channel: "http", identity, gate: { kind: "current" }, action: { kind: "approve" } });

    const queued = await current(ADMIN_IDENTITY);
    expect(queued.ok && queued.value.outcome).toBe("not-pending");

    await queue.drain();
    const parked = await current(ADMIN_IDENTITY);
    expect(parked.ok && parked.value.outcome).toBe("accepted");
    expect(dec.decisions.get(`${runId}:review`)?.approver).toEqual(ADMIN);
  });

  it("recordApproval accepts an approval that lands in the `running` window (no lost wakeup)", async () => {
    // Reproduces the race: the notifier fires from INSIDE the hook, while the
    // worker is still mid-`processRun` (status === "running") and the `suspended`
    // status has NOT yet been folded back into the run store. An approval arriving
    // here must be accepted — gated on the pending marker (written before notify),
    // not the lagging run-store status — or it is dropped and the run is stranded.
    const dag = twoWaveDag();
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const dec = inMemoryDecisionStore();
    let counter = 0;
    let service: TestService;
    const observed: { statusAtNotify: string; decisionOk: boolean }[] = [];
    const racyNotifier: HumanReviewNotifierPort = {
      async notify(notification) {
        const n = asReview(notification);
        // We are inside the hook → the worker has set `running` but not yet `suspended`.
        const statusAtNotify = store.runs.get(n.runId)!.status.kind;
        const decided = await service.decide(n.runId, n.nodeId, { kind: "approve" });
        observed.push({ statusAtNotify, decisionOk: decided.ok });
        return ok(undefined);
      },
    };
    service = createTestService({
      runStore: store.port,
      runQueue: queue.port,
      decisions: dec.port,
      tenant: TENANT,
      notifier: racyNotifier,
      executor: realExecutor(dag),
      clock: () => 1_000,
      newRunId: () => mkRunId(`run-${++counter}`),
    });
    queue.setProcessor(service.processRun);

    const runId = await startRunOrThrow(service);

    // park (notify fires + records the decision mid-flight, re-enqueuing) → resume → complete
    await queue.drain();

    expect(observed).toEqual([{ statusAtNotify: "running", decisionOk: true }]);
    expect(store.runs.get(runId)!.status.kind).toBe("completed");
  });

  it("two valid approvals racing the SAME open gate → execute once, notify once, consume once (ADR-0060 duplicate-approval window)", async () => {
    // Two approvals can both observe the open gate, but resolvePending's SET NX
    // preserves the first action. Both durable outcomes may enqueue (the queue is
    // intentionally non-idempotent); the single-flight lock + terminal guard mean
    // the gated node executes exactly once and the second slice is a no-op.
    let draftRuns = 0;
    let reviewRuns = 0;
    const dag = twoWaveDag({ onDraft: () => { draftRuns++; }, onReview: () => { reviewRuns++; } });
    const { service, store, queue, dec, notif } = setup(dag);

    const runId = await startRunOrThrow(service);

    await queue.drain(); // park at the review gate + notify (1)
    expect(store.runs.get(runId)!.status.kind).toBe("suspended");
    expect(notif.sent).toHaveLength(1);

    // The SAME approval twice (a retried request) races the open gate: the first
    // decision is durable and the second is its duplicate; both enqueue an
    // idempotent wakeup.
    const first = await service.decide(runId, "review" as NodeId, { kind: "approve" }, ALICE_IDENTITY);
    const second = await service.decide(runId, "review" as NodeId, { kind: "approve" }, ALICE_IDENTITY);
    expect(first.ok && first.value.outcome).toBe("accepted");
    expect(second.ok && second.value.outcome).toBe("duplicate");
    expect(dec.decisions.get(`${runId}:review`)).toEqual({ channel: "http", approver: ALICE, action: { kind: "approve" }, decidedAtMs: epochMsOf(1_000) });
    expect(queue.pending).toHaveLength(2);

    // Drain both jobs. The first resumes → completes + consumes (clears) the gate;
    // the second hits the terminal guard in processRun and is a no-op slice.
    await queue.drain();

    const done = store.runs.get(runId)!;
    expect(done.status.kind).toBe("completed");
    if (done.status.kind === "completed") expect(done.status.output).toBe("review-out");

    // EXACTLY-ONCE effects despite the duplicate approval:
    expect(draftRuns).toBe(1);                                    // upstream node ran once
    expect(reviewRuns).toBe(1);                                   // gated node executed once
    expect(notif.sent).toHaveLength(1);                           // no duplicate notification
    expect(dec.clears).toEqual([`${runId}:review`]);             // decision consumed exactly once
    expect(dec.decisions.has(`${runId}:review`)).toBe(false);     // and not left dangling
    expect(queue.pending).toHaveLength(0);                        // both jobs drained
  });

  it("processRun for a terminal (completed) run is a no-op — never re-executes", async () => {
    let draftRuns = 0;
    let reviewRuns = 0;
    const dag = twoWaveDag({ onDraft: () => { draftRuns++; }, onReview: () => { reviewRuns++; } });
    const { service, store, queue } = setup(dag);

    const runId = await startRunOrThrow(service);

    await queue.drain(); // park
    await service.decide(runId, "review" as NodeId, { kind: "approve" });
    await queue.drain(); // resume → complete
    expect(store.runs.get(runId)!.status.kind).toBe("completed");
    expect(draftRuns).toBe(1);
    expect(reviewRuns).toBe(1);

    // A stray double-enqueue AFTER completion (e.g. a duplicate/replayed approval
    // re-waking the run) must hit the terminal guard, not re-run the DAG's
    // side-effecting nodes.
    const replay = await service.processRun(store.acquireLease(runId));
    expect(replay.ok).toBe(true);
    expect(store.runs.get(runId)!.status.kind).toBe("completed");
    expect(draftRuns).toBe(1); // unchanged — guard held
    expect(reviewRuns).toBe(1);
  });

  it("processRun for an unknown run is an ok no-op (stale enqueue)", async () => {
    const dag = twoWaveDag();
    const { service, store } = setup(dag);
    const res = await service.processRun(store.acquireLease(mkRunId("ghost")));
    expect(res.ok).toBe(true);
  });

  it("returns a failed run-record read for the queue to retry, leaving the run as it was", async () => {
    const { service, store } = setup(oneNodeDag());
    const runId = await startRunOrThrow(service);
    const outage: HostError = { kind: "redis-unavailable", operation: "GET run" };
    store.port.get = async () => err(outage);

    expect(await service.processRun(store.acquireLease(runId))).toEqual(err(outage));
    expect(store.runs.get(runId)?.status.kind).toBe("queued");
  });

  it("LC-2: a wake of a run awaiting re-authorization does nothing — no execution, its status and checkpoint unchanged, one warn", async () => {
    let runs = 0;
    const dag = defineDag({
      id: "test-dag",
      nodes: { only: makeNode("only", { run: async () => { runs++; return ok("done"); } }) },
      edges: [{ from: DAG_INPUT, to: "only" }],
      outputNodeId: "only",
    });
    const warns: { readonly msg: string; readonly data: unknown }[] = [];
    const logger: LogPort = { info: () => {}, warn: (msg, data) => { warns.push({ msg, data }); }, error: () => {} };
    const { service, store, queue } = setup(dag, { logger });
    const runId = await startRunOrThrow(service);
    queue.pending.length = 0;
    await parkAwaitingReauthorization(store, runId);
    const parked = store.runs.get(runId)!;

    expect(await service.processRun(store.acquireLease(runId))).toEqual(ok(undefined));

    expect(runs).toBe(0);
    expect(store.runs.get(runId)).toEqual(parked);
    expect(warns).toEqual([{
      msg: "hitl: processRun for a run awaiting re-authorization — ignoring",
      data: { runId, status: "awaiting-reauthorization" },
    }]);
  });

  it("LC-2: reconciliation skips a run awaiting re-authorization", async () => {
    const { service, store, queue } = setup(oneNodeDag());
    const runId = await startRunOrThrow(service);
    queue.pending.length = 0;
    await parkAwaitingReauthorization(store, runId);

    expect(await service.reconcileActiveRuns()).toEqual(ok([]));
    expect(queue.pending).toHaveLength(0);
  });

  it("LC-2: a reauthorized run is woken by reconciliation and resumes through running to completion", async () => {
    const { service, store, queue } = setup(oneNodeDag());
    const runId = await startRunOrThrow(service);
    queue.pending.length = 0;
    const lease = await parkAwaitingReauthorization(store, runId);
    // Only markReauthorized writes `reauthorized`; this row drives the store past it to reach the reconcile it tests.
    // @ts-expect-error -- a worker update cannot name reauthorized
    expect(await store.port.setStatus(lease, { kind: "reauthorized", nodeId: "only" as NodeId })).toEqual(ok(undefined));

    expect(await service.reconcileActiveRuns()).toEqual(ok([{ kind: "woken", runId }]));
    await queue.drain();

    expect(store.runs.get(runId)?.status).toEqual({ kind: "completed", output: "done" });
  });

  it("a handed-over run stays running, is ended by nobody, and completes on the wakeup put back for it", async () => {
    const dag = oneNodeDag();
    const real = realExecutor(dag);
    let handOver = true;
    const { logger, logs } = collectLogs();
    const { service, store, queue } = setup(dag, {
      logger,
      executor: { ...real, run: async (req) => (handOver ? ok({ kind: "handed-over" }) : real.run(req)) },
    });
    const runId = await startRunOrThrow(service);
    queue.pending.length = 0;

    expect(await service.processRun(store.acquireLease(runId))).toEqual(ok(undefined));

    expect(store.runs.get(runId)?.status).toEqual({ kind: "running" });
    expect(queue.pending).toEqual([runId]);
    // An ordinary part of a deploy: nothing at warn or error level.
    expect(logs).toEqual([{ level: "info", msg: "hitl: host stopping — handing the run over to another host", data: { runId } }]);

    handOver = false;
    await queue.drain();
    expect(store.runs.get(runId)?.status).toEqual({ kind: "completed", output: "done" });
  });

  it("a run claimed by a host that is already handing over is put back untouched", async () => {
    const { service, store, queue } = setup(oneNodeDag(), {
      executor: { ...realExecutor(oneNodeDag()), run: async () => { throw new Error("the executor may not run"); } },
    });
    const runId = await startRunOrThrow(service);
    queue.pending.length = 0;
    const lease: RunLease = { ...store.acquireLease(runId), handover: AbortSignal.abort() };

    expect(await service.processRun(lease)).toEqual(ok(undefined));

    expect(store.runs.get(runId)?.status).toEqual({ kind: "queued" });
    expect(queue.pending).toEqual([runId]);
  });

  it("a handover whose wakeup cannot be put back is an error, so the queue delivers its own again", async () => {
    const down: HostError = { kind: "redis-unavailable", operation: "enqueue" };
    const { service, store, queue } = setup(oneNodeDag(), {
      executor: { ...realExecutor(oneNodeDag()), run: async () => ok({ kind: "handed-over" }) },
    });
    const runId = await startRunOrThrow(service);
    queue.port.enqueue = async () => err(down);

    expect(await service.processRun(store.acquireLease(runId))).toEqual(err(down));
  });

  it("fails closed before executor invocation when the durable running write fails", async () => {
    const dag = oneNodeDag();
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const baseExecutor = realExecutor(dag);
    let runCalls = 0;
    const executor: RunExecutorPort = {
      seedCheckpoint: baseExecutor.seedCheckpoint,
      async run(req) { runCalls += 1; return baseExecutor.run(req); },
    };
    const failingStore: RunStorePort = {
      ...store.port,
      async setStatus(lease, status) {
        if (status.kind === "running") return err({ kind: "redis-unavailable", operation: "setStatus(running)" });
        return store.port.setStatus(lease, status);
      },
    };
    const service = createTestService({
      runStore: failingStore,
      runQueue: queue.port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor,
      clock: () => 1_000,
      newRunId: () => mkRunId("run-running-write-failure"),
    });

    const runId = await startRunOrThrow(service);
    const result = await service.processRun(store.acquireLease(runId));

    expect(result).toEqual(err({ kind: "redis-unavailable", operation: "setStatus(running)" }));
    expect(runCalls).toBe(0);
    expect(store.runs.get(runId)?.status.kind).toBe("queued");
  });

  it("settles a corrupt-checkpoint run `failed` and returns ok (no infinite retry)", async () => {
    // The corrupt-checkpoint branch cannot heal on retry, so processRun settles
    // the run terminal `failed` (a status poll
    // surfaces it) and returns OK so the worker acks the job rather than
    // re-processing the same corrupt state forever. The unit boundary
    // (makeRunStoreJobLike rejecting the checkpoint) is covered in
    // run-store-job.test.ts; this pins the service-level wiring end-to-end.
    const dag = twoWaveDag();
    const { service, store, notif } = setup(dag);

    const runId = await startRunOrThrow(service);

    // Corrupt the persisted checkpoint in place (torn / garbage Redis value).
    const rec = store.runs.get(runId)!;
    store.runs.set(runId, { ...rec, checkpoint: "}{ not a valid envelope" });

    const res = await service.processRun(store.acquireLease(runId));
    expect(res.ok).toBe(true); // acked — no queue retry
    expect(store.runs.get(runId)!.status.kind).toBe("failed"); // settled terminal
    // Nothing can say whether it was reviewed, so its owner team is told (ADR-0131).
    expect(notif.failed).toEqual([
      { kind: "run-failed", runId, dagId: "test-dag" as DagId, ownerTeam: OWNER_TEAM, error: { kind: "node-crash", message: "An unexpected error occurred" } },
    ]);
  });

  it("terminalizes a permanent executor failure so reconciliation cannot retry it forever", async () => {
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const permanent: FrameworkError = {
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: "__executor__" as NodeId,
      message: "DAG is no longer registered",
    };
    const seeded = realExecutor(oneNodeDag());
    const executor: RunExecutorPort = {
      seedCheckpoint: seeded.seedCheckpoint,
      async run() { return ok({ kind: "failed", error: permanent }); },
    };
    const service = createTestService({
      runStore: store.port,
      runQueue: queue.port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor,
      clock: () => 1_000,
      newRunId: () => mkRunId("removed-dag-run"),
    });
    const runId = await startRunOrThrow(service);

    expect(await service.processRun(store.acquireLease(runId))).toEqual(ok(undefined));
    expect(store.runs.get(runId)?.status).toEqual({ kind: "failed", error: permanent });
    expect(store.active.has(runId)).toBe(false);
    expect(await service.reconcileActiveRuns()).toEqual(ok([]));
  });

  it("returns executor infrastructure errors for queue retry without terminalizing the run", async () => {
    // A typed executor Err detected before a run outcome exists is not a DAG
    // outcome. Keep the run non-terminal at its running entry fence and let the
    // queue retry. Post-transition checkpoint loss is a separate failed outcome.
    const dag = twoWaveDag();
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const dec = inMemoryDecisionStore();
    const notif = recordingNotifier();
    let counter = 0;
    const real = realExecutor(dag);
    const executor: RunExecutorPort = {
      seedCheckpoint: real.seedCheckpoint,
      async run() {
        return err({ kind: "internal-invariant-violated", message: "infra boom", context: {} });
      },
    };
    let terminalWrites = 0;
    const trackingStore: RunStorePort = {
      ...store.port,
      async setStatus(lease, status: WorkerStatusUpdate) {
        if (status.kind === "failed") terminalWrites++;
        return store.port.setStatus(lease, status);
      },
    };
    const service = createTestService({
      runStore: trackingStore, runQueue: queue.port, decisions: dec.port, tenant: TENANT,
      notifier: notif.port, executor, clock: () => 1_000, newRunId: () => mkRunId(`run-${++counter}`),
    });

    const runId = await startRunOrThrow(service);
    const res = await service.processRun(store.acquireLease(runId));
    expect(res).toEqual(err({ kind: "internal-invariant-violated", message: "infra boom", context: {} }));
    expect(terminalWrites).toBe(0);
    expect(store.runs.get(runId)?.status.kind).toBe("running");
  });

  it("returns err (queue retry) when folding a `completed` outcome into the store fails", async () => {
    // The completed-outcome fold fails while writing `completed`; the outcome is
    // not durably recorded, so processRun surfaces
    // the err for the worker to retry rather than silently losing the result.
    const dag = oneNodeDag();
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const dec = inMemoryDecisionStore();
    const notif = recordingNotifier();
    let counter = 0;
    const failingStore: RunStorePort = {
      ...store.port,
      async setStatus(lease, status: WorkerStatusUpdate) {
        if (status.kind === "completed") return err({ kind: "redis-unavailable", operation: "setStatus(completed)" });
        return store.port.setStatus(lease, status);
      },
    };
    const service = createTestService({
      runStore: failingStore, runQueue: queue.port, decisions: dec.port, tenant: TENANT,
      notifier: notif.port, executor: realExecutor(dag), clock: () => 1_000, newRunId: () => mkRunId(`run-${++counter}`),
    });

    const runId = await startRunOrThrow(service);
    const res = await service.processRun(store.acquireLease(runId));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
  });

  it("treats publication uncertainty as accepted and requests the normal wakeup", async () => {
    const store = inMemoryRunStore();
    const uncertainStore: RunStorePort = {
      ...store.port,
      async create(record) {
        const created = await store.port.create(record);
        return created.ok ? ok({ kind: "publication-uncertain" }) : created;
      },
    };
    const delivered: RunId[] = [];
    const service = createTestService({
      runStore: uncertainStore,
      runQueue: { ...NEVER_HELD, async enqueue(runId) { delivered.push(runId); return ok(undefined); } },
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId("uncertain-run"),
    });

    const started = await service.start();

    expect(started).toEqual(ok({ runId: "uncertain-run" as RunId }));
    expect(delivered).toEqual(["uncertain-run" as RunId]);
    expect(store.runs.has("uncertain-run" as RunId)).toBe(true);
  });

  it("keeps an accepted run durable when the initial wakeup fails, then reconciliation wakes it", async () => {
    const store = inMemoryRunStore();
    const delivered: RunId[] = [];
    let failEnqueue = true;
    const queue: RunQueuePort = {
      ...NEVER_HELD,
      async enqueue(runId) {
        if (failEnqueue) return err({ kind: "redis-unavailable", operation: "initial enqueue" });
        delivered.push(runId);
        return ok(undefined);
      },
    };
    const service = createTestService({
      runStore: store.port,
      runQueue: queue,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId("run-enqueue-failure"),
      logger: THROWING_ERROR_LOGGER,
    });

    const started = await service.start();
    expect(started.ok).toBe(true);
    const durable = store.runs.get("run-enqueue-failure" as RunId)!;
    expect(durable.status.kind).toBe("queued");
    expect(store.active.has(durable.runId)).toBe(true);

    failEnqueue = false;
    const reconciled = await service.reconcileActiveRuns();
    expect(reconciled).toEqual(ok([{ kind: "woken", runId: durable.runId }]));
    expect(delivered).toEqual([durable.runId]);
  });

  it("a fresh service instance reconciles an accepted queued run after restart", async () => {
    const store = inMemoryRunStore();
    const decisions = inMemoryDecisionStore();
    const common = {
      runStore: store.port,
      decisions: decisions.port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId("restart-run"),
    };
    const beforeRestart = createTestService({
      ...common,
      runQueue: { ...NEVER_HELD, async enqueue() { return err({ kind: "redis-unavailable", operation: "queue down" }); } },
    });
    expect((await beforeRestart.start()).ok).toBe(true);

    const delivered: RunId[] = [];
    const afterRestart = createTestService({
      ...common,
      runQueue: { ...NEVER_HELD, async enqueue(runId) { delivered.push(runId); return ok(undefined); } },
    });
    expect(await afterRestart.reconcileActiveRuns()).toEqual(ok([
      { kind: "woken", runId: "restart-run" as RunId },
    ]));
    expect(delivered).toEqual(["restart-run" as RunId]);
  });

  it("surfaces active enumeration errors through the typed reconciliation result", async () => {
    const store = inMemoryRunStore();
    const brokenStore: RunStorePort = {
      ...store.port,
      async listActiveRunIds() {
        return err({ kind: "redis-unavailable", operation: "SMEMBERS active" });
      },
    };
    const service = createTestService({
      runStore: brokenStore,
      runQueue: inMemoryRunQueue(store.acquireLease).port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId("unused"),
    });

    const reconciled = await service.reconcileActiveRuns();
    expect(reconciled.ok).toBe(false);
    if (!reconciled.ok) expect(reconciled.error.kind).toBe("redis-unavailable");
  });

  it("continues reconciliation after a run-specific inspection failure", async () => {
    const store = inMemoryRunStore();
    const corruptRunId = mkRunId("corrupt-run");
    const healthyRunId = mkRunId("healthy-run");
    const inspectionError: HostError = {
      kind: "internal-invariant-violated",
      message: "corrupt checkpoint",
      context: { runId: corruptRunId },
    };
    const inspectingStore: RunStorePort = {
      ...store.port,
      async get(runId) {
        return runId === corruptRunId ? err(inspectionError) : store.port.get(runId);
      },
    };
    const delivered: RunId[] = [];
    const ids = [corruptRunId, healthyRunId];
    const service = createTestService({
      runStore: inspectingStore,
      runQueue: { ...NEVER_HELD, async enqueue(runId) { delivered.push(runId); return ok(undefined); } },
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => ids.shift()!,
      logger: THROWING_ERROR_LOGGER,
    });
    expect((await service.start()).ok).toBe(true);
    expect((await service.start()).ok).toBe(true);
    delivered.length = 0;

    const reconciled = await service.reconcileActiveRuns();

    expect(reconciled).toEqual(ok([
      { kind: "inspection-failed", runId: corruptRunId, error: inspectionError },
      { kind: "woken", runId: healthyRunId },
    ]));
    expect(delivered).toEqual([healthyRunId]);
  });

  /** A started run whose lease answers as `held`. */
  const startedRunHeldAs = async (held: Result<boolean, HostError>) => {
    const world = setup(oneNodeDag());
    const runId = await startRunOrThrow(world.service);
    world.queue.pending.length = 0;
    world.queue.port.isHeld = async () => held;
    return { ...world, runId };
  };

  it("reconciliation leaves a run alone while a worker holds it, and wakes it once it is let go", async () => {
    const { service, queue, runId } = await startedRunHeldAs(ok(true));

    expect(await service.reconcileActiveRuns()).toEqual(ok([]));
    expect(await service.reconcileActiveRuns()).toEqual(ok([]));
    expect(queue.pending).toEqual([]);

    queue.port.isHeld = async () => ok(false);
    expect(await service.reconcileActiveRuns()).toEqual(ok([{ kind: "woken", runId }]));
    expect(queue.pending).toEqual([runId]);
  });

  it("reconciliation reports a run whose lease cannot be read as inspection-failed, waking nothing", async () => {
    const unreadable: HostError = { kind: "redis-unavailable", operation: "GET lease" };
    const { service, queue, runId } = await startedRunHeldAs(err(unreadable));

    expect(await service.reconcileActiveRuns()).toEqual(ok([{ kind: "inspection-failed", runId, error: unreadable }]));
    expect(queue.pending).toEqual([]);
  });

  it("reconciliation skips a suspended run with no durable decision", async () => {
    const dag = twoWaveDag();
    const { service, queue, store } = setup(dag);
    const runId = await startRunOrThrow(service);
    await queue.drain();
    expect(store.runs.get(runId)?.status.kind).toBe("suspended");
    expect(queue.pending).toHaveLength(0);

    expect(await service.reconcileActiveRuns()).toEqual(ok([]));
    expect(queue.pending).toHaveLength(0);
  });

  it("reconciliation reports a suspended run whose decision cannot be read as inspection-failed, waking nothing", async () => {
    const dag = twoWaveDag();
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const dec = inMemoryDecisionStore();
    const unreadable: HostError = { kind: "redis-unavailable", operation: "getDecision" };
    let decisionsReadable = true; // the park itself reads the gate's decision
    let counter = 0;
    const service = createTestService({
      runStore: store.port,
      runQueue: queue.port,
      decisions: {
        ...dec.port,
        getDecision: async (id, nodeId) => (decisionsReadable ? dec.port.getDecision(id, nodeId) : err(unreadable)),
      },
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(dag),
      clock: () => 1_000,
      newRunId: () => mkRunId(`run-${++counter}`),
    });
    queue.setProcessor(service.processRun);
    const runId = await startRunOrThrow(service);
    await queue.drain();
    expect(store.runs.get(runId)?.status.kind).toBe("suspended");
    decisionsReadable = false;

    expect(await service.reconcileActiveRuns()).toEqual(ok([{ kind: "inspection-failed", runId, error: unreadable }]));
    expect(queue.pending).toHaveLength(0);
  });

  it("a stored decision whose direct wakeup fails completes after reconciliation", async () => {
    // Resolution succeeds durably while the direct queue wakeup fails. The
    // acceptance remains successful; a later server-owned sweep must discover
    // the non-terminal run and resume it without another human request.
    const dag = twoWaveDag();
    const store = inMemoryRunStore();
    const baseQueue = inMemoryRunQueue(store.acquireLease);
    const dec = inMemoryDecisionStore();
    const notif = recordingNotifier();
    let counter = 0;
    let failEnqueue = false;
    const queuePort: RunQueuePort = {
      ...NEVER_HELD,
      async enqueue(runId) {
        if (failEnqueue) return err({ kind: "redis-unavailable", operation: "enqueue" });
        return baseQueue.port.enqueue(runId);
      },
    };
    const service = createTestService({
      runStore: store.port, runQueue: queuePort, decisions: dec.port, tenant: TENANT,
      notifier: notif.port, executor: realExecutor(dag), clock: () => 1_000, newRunId: () => mkRunId(`run-${++counter}`),
      logger: THROWING_ERROR_LOGGER,
    });
    baseQueue.setProcessor(service.processRun);

    const runId = await startRunOrThrow(service);
    await baseQueue.drain(); // park at the review gate
    expect(store.runs.get(runId)!.status.kind).toBe("suspended");

    failEnqueue = true;
    const res = await service.decide(runId, "review" as NodeId, { kind: "approve" });
    expect(res.ok).toBe(true); // durable acceptance is authoritative
    expect(dec.decisions.has(`${runId}:review`)).toBe(true);
    expect(store.runs.get(runId)?.status.kind).toBe("suspended");

    failEnqueue = false;
    const reconciled = await service.reconcileActiveRuns();
    expect(reconciled.ok).toBe(true);
    await baseQueue.drain();
    expect(store.runs.get(runId)?.status.kind).toBe("completed");
  });

  it("a throwing reconciliation logger cannot replace a typed wakeup-failed attempt", async () => {
    const store = inMemoryRunStore();
    const service = createTestService({
      runStore: store.port,
      runQueue: { ...NEVER_HELD, async enqueue() { return err({ kind: "redis-unavailable", operation: "enqueue" }); } },
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId("reconcile-logger-run"),
      logger: THROWING_ERROR_LOGGER,
    });
    const runId = await startRunOrThrow(service);

    const result = await service.reconcileActiveRuns();

    expect(result.ok && result.value).toEqual([{
      kind: "wakeup-failed",
      runId,
      error: { kind: "redis-unavailable", operation: "enqueue" },
    }]);
  });

  it("getRun reflects the lifecycle: queued → suspended → completed", async () => {
    const dag = twoWaveDag();
    const { service, queue } = setup(dag);

    const runId = await startRunOrThrow(service);

    const q = await service.getRun(runId);
    expect(q.ok && q.value?.record.status.kind).toBe("queued");

    await queue.drain();
    const s = await service.getRun(runId);
    expect(s.ok && s.value?.record.status.kind).toBe("suspended");

    await service.decide(runId, "review" as NodeId, { kind: "approve" });
    await queue.drain();
    const c = await service.getRun(runId);
    expect(c.ok && c.value?.record.status.kind).toBe("completed");
  });
});

// ---------------------------------------------------------------------------
// Approval attempts: one atomic decision, audited attempts, the acting principal (AS-043, FR-028)
// ---------------------------------------------------------------------------

type AuditRecord = { readonly level: string; readonly message: string; readonly data: Readonly<Record<string, unknown>> | undefined };

/** An audit sink recording every call, and what the decision store held at each. */
const recordingAudit = (heldAt: () => number) => {
  const records: (AuditRecord & { readonly decisionsHeld: number })[] = [];
  const at = (level: string) => (message: string, data?: Readonly<Record<string, unknown>>) => {
    records.push({ level, message, data, decisionsHeld: heldAt() });
  };
  const port: LogPort = { info: at("info"), warn: at("warn"), error: at("error") };
  return { port, records };
};

describe("HITL run service — approval attempts (AS-043)", () => {

  /** A run parked at its review gate, with an audit sink observing the decision store. */
  const parkedRun = async () => {
    let held = (): number => 0;
    const audit = recordingAudit(() => held());
    const world = setup(twoWaveDag(), { audit: audit.port });
    held = () => world.dec.decisions.size;
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    world.queue.pending.length = 0;
    return { ...world, audit, runId };
  };

  it("AS-043: exactly one decision is accepted per gate; every attempt is audited once, after its write, with its outcome", async () => {
    const { service, dec, audit, queue, runId } = await parkedRun();

    const refused = await service.decide(runId, "review" as NodeId, { kind: "approve" }, OUTSIDER_IDENTITY);
    const accepted = await service.decide(runId, "review" as NodeId, { kind: "approve" }, ALICE_IDENTITY);
    const repeated = await service.decide(runId, "review" as NodeId, { kind: "approve" }, ALICE_IDENTITY);
    const later = await service.decide(runId, "review" as NodeId, { kind: "reject", reason: "no" }, BOB_IDENTITY);

    expect([refused, accepted, repeated, later].map((r) => r.ok && r.value.outcome)).toEqual(["unauthorized", "accepted", "duplicate", "not-pending"]);
    expect(audit.records.map((r) => [r.message, r.data?.outcome])).toEqual([
      ["hitl-decision", "unauthorized"],
      ["hitl-decision", "accepted"],
      ["hitl-decision", "duplicate"],
      ["hitl-decision", "not-pending"],
    ]);
    // The accepted record is emitted after its one write; the refused one before any.
    expect(audit.records.map((r) => r.decisionsHeld)).toEqual([0, 1, 1, 1]);
    expect(dec.decisions.get(`${runId}:review`)).toEqual({ channel: "http", approver: ALICE, action: { kind: "approve" }, decidedAtMs: epochMsOf(1_000) });
    // Accepted and duplicate wake the run; refused and not-pending do not.
    expect(queue.pending).toEqual([runId, runId]);
  });

  it("AS-043: the audit record names the run, channel, approver and gate; only the accepted one names the acting principal", async () => {
    const { service, audit, runId } = await parkedRun();

    await service.decide(runId, "review" as NodeId, { kind: "approve" }, OUTSIDER_IDENTITY);
    await service.decide(runId, "review" as NodeId, { kind: "approve" }, ALICE_IDENTITY);
    await service.recordApproval(runId, { channel: "teams", clicker: MEMBER_CLICKER, teamsActivityId: ACTIVITY, gate: REVIEW_CARD, action: { kind: "approve" } });

    expect(audit.records.map((r) => r.data)).toEqual([
      { outcome: "unauthorized", runId, atMs: 1_000, channel: "http", approver: OUTSIDER },
      { outcome: "accepted", runId, atMs: 1_000, channel: "http", approver: ALICE, nodeId: "review", executesAs: { kind: "unbrokered" } },
      { outcome: "not-pending", runId, atMs: 1_000, channel: "teams", approver: { kind: "teams-user", aadObjectId: MEMBER_OID }, teamsActivityId: ACTIVITY, nodeId: "review" },
    ]);
  });

  it("AS-043: the service authorizes each request against the run's owning team: every refused clicker writes nothing and wakes nothing", async () => {
    const { service, dec, queue, audit, runId } = await parkedRun();
    const click = (clicker: TeamsClicker) =>
      service.recordApproval(runId, { channel: "teams", clicker, teamsActivityId: ACTIVITY, gate: REVIEW_CARD, action: { kind: "approve" } });

    const refused = [
      await service.decide(runId, "review" as NodeId, { kind: "approve" }, OUTSIDER_IDENTITY),
      await click({ kind: "unknown" }),
      await click({ kind: "unmapped", aadObjectId: MEMBER_OID }),
      await click({ kind: "teams-approver", aadObjectId: MEMBER_OID, canRunDag: (team) => team === markTeam("other-team") }),
    ];

    expect(refused.map((r) => r.ok && r.value.outcome)).toEqual(["unauthorized", "unauthorized", "unauthorized", "unauthorized"]);
    // A refusal is always against a known run's owning team, so it carries that run's view.
    expect(refused.map((r) => r.ok && r.value.outcome === "unauthorized" && r.value.view.record.runId)).toEqual([runId, runId, runId, runId]);
    expect(dec.decisions.size).toBe(0);
    expect(queue.pending).toHaveLength(0);
    expect(audit.records.map((r) => r.data?.approver)).toEqual([
      OUTSIDER,
      { kind: "unknown" },
      { kind: "teams-user", aadObjectId: MEMBER_OID },
      { kind: "teams-user", aadObjectId: MEMBER_OID },
    ]);
  });

  it("AS-043: a Teams member of the owning team is accepted, its decision stored with its object id and activity id", async () => {
    const { service, dec, runId } = await parkedRun();

    const accepted = await service.recordApproval(runId, { channel: "teams", clicker: MEMBER_CLICKER, teamsActivityId: ACTIVITY, gate: REVIEW_CARD, action: { kind: "approve" } });

    expect(accepted.ok && accepted.value.outcome).toBe("accepted");
    expect(dec.decisions.get(`${runId}:review`)).toEqual({
      channel: "teams",
      approver: { kind: "teams-user", aadObjectId: MEMBER_OID },
      teamsActivityId: ACTIVITY,
      action: { kind: "approve" },
      decidedAtMs: epochMsOf(1_000),
    });
  });

  it("AS-043: an unknown run is not-pending to any named approver, and a click naming none is unauthorized", async () => {
    const { service, dec, audit } = await parkedRun();
    const unknown = mkRunId("unknown-run");

    const overHttp = await service.decide(unknown, "review" as NodeId, { kind: "approve" }, OUTSIDER_IDENTITY);
    const unmapped = await service.recordApproval(unknown, { channel: "teams", clicker: { kind: "unmapped", aadObjectId: MEMBER_OID }, teamsActivityId: ACTIVITY, gate: REVIEW_CARD, action: { kind: "approve" } });
    const anonymous = await service.recordApproval(unknown, { channel: "teams", clicker: { kind: "unknown" }, teamsActivityId: ACTIVITY, gate: REVIEW_CARD, action: { kind: "approve" } });

    // The channel is answered run-unknown whatever approver the attempt named;
    // the audit record keeps the outcome each attempt came to.
    expect([overHttp, unmapped, anonymous]).toEqual([
      ok({ outcome: "run-unknown" }),
      ok({ outcome: "run-unknown" }),
      ok({ outcome: "run-unknown" }),
    ]);
    expect(dec.decisions.size).toBe(0);
    expect(audit.records.map((r) => r.data?.outcome)).toEqual(["not-pending", "not-pending", "unauthorized"]);
  });

  it("AS-043: an attempt whose decision write fails infrastructurally decides no outcome: an error, no audit record, no wakeup, and a log line naming its run, channel, approver and error", async () => {
    let held = (): number => 0;
    const audit = recordingAudit(() => held());
    const diagnostics = recordingAudit(() => 0);
    const world = setup(twoWaveDag(), { audit: audit.port, logger: diagnostics.port });
    held = () => world.dec.decisions.size;
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    world.queue.pending.length = 0;
    world.dec.port.resolvePending = async () => err({ kind: "redis-unavailable", operation: "SET NX" });

    const failed = await world.service.decide(runId, "review" as NodeId, { kind: "approve" }, BOB_IDENTITY);

    expect(failed).toEqual(err({ kind: "redis-unavailable", operation: "SET NX" }));
    // No outcome was decided, so the audit channel holds no record of any kind, and nothing is woken.
    expect(audit.records).toHaveLength(0);
    expect(world.queue.pending).toHaveLength(0);
    expect(diagnostics.records.filter((r) => r.level === "error").map((r) => [r.message, r.data])).toEqual([
      ["hitl: approval attempt failed before its outcome was decided — not audited", { runId, channel: "http", approver: "realm user bob", error: "redis-unavailable", message: expect.stringContaining("SET NX") }],
    ]);
  });

  it("an attempt whose run cannot be loaded is not audited, and is logged with the Teams clicker it names", async () => {
    const diagnostics = recordingAudit(() => 0);
    const world = setup(twoWaveDag(), { logger: diagnostics.port });
    world.store.port.getMetadata = async () => err({ kind: "redis-unavailable", operation: "GET run" });
    const runId = mkRunId("unloadable-run");

    const failed = await world.service.recordApproval(runId, { channel: "teams", clicker: MEMBER_CLICKER, teamsActivityId: ACTIVITY, gate: REVIEW_CARD, action: { kind: "approve" } });

    expect(failed).toEqual(err({ kind: "redis-unavailable", operation: "GET run" }));
    expect(diagnostics.records.filter((r) => r.message === "hitl-decision")).toHaveLength(0);
    expect(diagnostics.records.filter((r) => r.level === "error").map((r) => r.data)).toEqual([
      { runId, channel: "teams", approver: `teams user ${MEMBER_OID}`, error: "redis-unavailable", message: expect.stringContaining("GET run") },
    ]);
  });

  it("a recorded decision whose wakeup fails is kept, and the failure is logged for reconciliation — for a duplicate too", async () => {
    const diagnostics = recordingAudit(() => 0);
    const world = setup(twoWaveDag(), { logger: diagnostics.port });
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    world.queue.port.enqueue = async () => err({ kind: "redis-unavailable", operation: "enqueue" });

    const accepted = await world.service.decide(runId, "review" as NodeId, { kind: "approve" });
    const repeated = await world.service.decide(runId, "review" as NodeId, { kind: "approve" });

    expect([accepted, repeated].map((r) => r.ok && r.value.outcome)).toEqual(["accepted", "duplicate"]);
    expect(world.dec.decisions.size).toBe(1);
    expect(diagnostics.records.filter((r) => r.level === "error").map((r) => [r.message, r.data?.outcome])).toEqual([
      ["hitl: decision recorded but resume wakeup failed — reconciliation will retry", "accepted"],
      ["hitl: decision recorded but resume wakeup failed — reconciliation will retry", "duplicate"],
    ]);
  });

  it("AS-043: the approval request and the run's view state the principal the gated step acts as", async () => {
    const { service, notif, runId } = await parkedRun();

    expect(notif.sent.map((n) => n.executesAs)).toEqual([{ kind: "unbrokered" }]);
    const view = await service.getRun(runId);
    expect(view.ok && view.value?.executesAs).toEqual({ kind: "unbrokered" });
    expect((await service.getRun(mkRunId("nope")))).toEqual(ok(null));
  });

  it("AS-043: the consumed decision becomes the run's one ApprovalRecord, written with the checkpoint past its gate", async () => {
    const { service, store, queue, runId } = await parkedRun();

    await service.decide(runId, "review" as NodeId, { kind: "approve" }, ALICE_IDENTITY);
    await queue.drain();

    const done = store.runs.get(runId)!;
    expect(done.status.kind).toBe("completed");
    expect(done.approvals).toEqual([{ channel: "http", approver: ALICE, nodeId: "review" as NodeId, action: "approve", decidedAtMs: epochMsOf(1_000) }]);
  });

  it("AS-043: a rejected run records the reject it consumed, once, then clears its decision", async () => {
    const { service, store, queue, dec, runId } = await parkedRun();

    await service.decide(runId, "review" as NodeId, { kind: "reject", reason: "wrong" }, BOB_IDENTITY);
    await queue.drain();

    const failed = store.runs.get(runId)!;
    expect(failed.status.kind).toBe("failed");
    expect(failed.approvals.map((a) => [a.action, a.approver])).toEqual([["reject", BOB]]);
    expect(dec.clears).toEqual([`${runId}:review`]);
    expect(dec.decisions.size).toBe(0);
  });

  it("AS-043: a pass that dies after recording a reject but before its terminal status records it once on retry", async () => {
    const { service, store, queue, dec, runId } = await parkedRun();
    await service.decide(runId, "review" as NodeId, { kind: "reject", reason: "wrong" }, BOB_IDENTITY);
    const setStatus = store.port.setStatus;
    let refuseFailed = true;
    store.port.setStatus = async (lease, status) => {
      if (status.kind === "failed" && refuseFailed) {
        refuseFailed = false;
        return err({ kind: "redis-unavailable", operation: "setStatus" });
      }
      return setStatus(lease, status);
    };

    const died = await service.processRun(store.acquireLease(runId));
    expect(died).toEqual(err({ kind: "redis-unavailable", operation: "setStatus" }));
    expect(dec.decisions.size).toBe(1);
    expect(await service.processRun(store.acquireLease(runId))).toEqual(ok(undefined));
    queue.pending.length = 0;

    const failed = store.runs.get(runId)!;
    expect(failed.status.kind).toBe("failed");
    expect(failed.approvals.map((a) => a.action)).toEqual(["reject"]);
    expect(dec.decisions.size).toBe(0);
  });

  it("AS-043: a reject whose record cannot be written leaves the run unsettled and its decision held, for the queue to retry", async () => {
    const { service, store, dec, runId } = await parkedRun();
    await service.decide(runId, "review" as NodeId, { kind: "reject", reason: "wrong" }, BOB_IDENTITY);
    const save = store.port.saveCheckpoint;
    store.port.saveCheckpoint = async () => err({ kind: "redis-unavailable", operation: "saveCheckpoint" });

    const res = await service.processRun(store.acquireLease(runId));

    expect(res).toEqual(err({ kind: "redis-unavailable", operation: "saveCheckpoint" }));
    expect(store.runs.get(runId)!.status.kind).toBe("running");
    expect(store.runs.get(runId)!.approvals).toEqual([]);
    expect(dec.decisions.size).toBe(1);
    store.port.saveCheckpoint = save;
  });

  it("AS-043: a reject's decision-cleanup failure is logged, and the failed run stands", async () => {
    const errors: string[] = [];
    const logger: LogPort = { info: () => {}, warn: () => {}, error: (m) => { errors.push(m); } };
    const world = setup(twoWaveDag(), { logger });
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    await world.service.decide(runId, "review" as NodeId, { kind: "reject", reason: "wrong" }, BOB_IDENTITY);
    world.dec.port.clear = async () => err({ kind: "redis-unavailable", operation: "DEL decision" });

    await world.queue.drain();

    expect(world.store.runs.get(runId)!.status.kind).toBe("failed");
    expect(errors).toContain("hitl: rejected decision cleanup failed after the run failed");
  });

  it("AS-043: a clock failure decides no outcome: an error before any read or write", async () => {
    const audit = recordingAudit(() => 0);
    const store = inMemoryRunStore();
    const service = createTestService({
      runStore: store.port,
      runQueue: inMemoryRunQueue(store.acquireLease).port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(twoWaveDag()),
      clock: () => Number.NaN,
      newRunId: () => mkRunId("unused"),
      audit: audit.port,
    });

    const res = await service.decide(mkRunId("any"), "review" as NodeId, { kind: "approve" });

    expect(res.ok).toBe(false);
    expect(audit.records).toHaveLength(0);
  });

  it("FR-027: a clock failure fails reconciliation closed: the window rule is never read without a valid now, and no run is woken", async () => {
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const deps = {
      runStore: store.port,
      runQueue: queue.port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(twoWaveDag()),
      newRunId: () => mkRunId("reconcile-clock-run"),
    };
    await startRunOrThrow(createTestService({ ...deps, clock: () => 0 }));
    queue.pending.length = 0;

    const res = await createTestService({ ...deps, clock: () => Number.NaN }).reconcileActiveRuns();

    expect(res.ok ? "ok" : res.error.kind).toBe("internal-invariant-violated");
    expect(queue.pending).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// A run settled failed: a server fault reaches the operator log (#59)
// ---------------------------------------------------------------------------

describe("HITL run service — a run settled failed as a server fault is logged once (#59)", () => {
  const RUN_FAILED = "hitl: run failed";

  /**
   * A one-node run whose node fails with `error`, through the real kernel,
   * started and drained to settlement: its settled status and every
   * RUN_FAILED line the service logged.
   */
  const settledWith = async (error: FrameworkError) => {
    const diagnostics = recordingAudit(() => 0);
    const failing = defineDag({
      id: "test-dag",
      nodes: { failing: makeNode("failing", { run: async () => err(error) }) },
      edges: [{ from: DAG_INPUT, to: "failing" }],
      outputNodeId: "failing",
    });
    const world = setup(failing, { logger: diagnostics.port });
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    return { runId, status: world.store.runs.get(runId)?.status, runFailed: diagnostics.records.filter((r) => r.message === RUN_FAILED) };
  };

  it("a run settled failed with a node-crash logs its formatted detail once, naming the run and the DAG", async () => {
    const crash = frameworkError.nodeCrash("internal-step", "upstream answered SECRET-CANARY-7f3a", { retriability: "non-retriable" });

    const { runId, status, runFailed } = await settledWith(crash);

    expect(status).toEqual({ kind: "failed", error: crash });
    expect(runFailed).toEqual([
      {
        level: "error",
        message: RUN_FAILED,
        data: { runId, dagId: "test-dag", kind: "node-crash", detail: expect.stringContaining("SECRET-CANARY-7f3a") },
        decisionsHeld: 0,
      },
    ]);
  });

  it("a run settled failed with a request-rejected is the caller's to read: no run-failed line", async () => {
    const rejected = frameworkError.requestRejected("lookup-company", "cvr", "CVR 12345678 was not found");

    const { status, runFailed } = await settledWith(rejected);

    expect(status).toEqual({ kind: "failed", error: rejected });
    expect(runFailed).toEqual([]);
  });
});

describe("HITL run service — the owner team hears of a run that failed after review (ADR-0131)", () => {
  const CRASH = frameworkError.nodeCrash("save", "insert answered SECRET-CANARY-7f3a", { retriability: "non-retriable" });
  const FAILURE_NOTICE = { kind: "run-failed", dagId: "test-dag" as DagId, ownerTeam: OWNER_TEAM } as const;

  // review (gated) -> save, which answers `saved`
  const reviewThenSave = (saved: Result<string, FrameworkError>): DagDef =>
    defineDag({
      id: "test-dag",
      nodes: {
        review: makeNode("review", { humanReview: { prompt: nonEmptyString("Save it?") }, run: async () => ok("draft") }),
        save: makeNode("save", { run: async () => saved }),
      },
      edges: [{ from: DAG_INPUT, to: "review" }, { from: "review", to: "save" }],
      outputNodeId: "save",
    });

  const approved = async (world: ReturnType<typeof setup>): Promise<RunId> => {
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    await world.service.decide(runId, "review" as NodeId, { kind: "approve" });
    await world.queue.drain();
    return runId;
  };

  it("a run that fails after its approval sends one notice with what the status poll says, never the internal detail, and none again on a repeated wake", async () => {
    const world = setup(reviewThenSave(err(CRASH)));
    const runId = await approved(world);
    expect(await world.service.processRun(world.store.acquireLease(runId))).toEqual(ok(undefined));

    expect(world.store.runs.get(runId)?.status).toEqual({ kind: "failed", error: CRASH });
    expect(world.notif.failed).toEqual([
      { ...FAILURE_NOTICE, runId, error: { kind: "node-crash", message: "An unexpected error occurred" } },
    ]);
  });

  /** Like the real one, but answers the slice after the approval with `resumed`. */
  const resumingWith = (dag: DagDef, resumed: RunExecutorPort["run"]): RunExecutorPort => {
    const real = realExecutor(dag);
    let slices = 0;
    return { ...real, run: (req) => (slices++ === 0 ? real.run(req) : resumed(req)) };
  };

  it.each<[string, RunExecutorPort["run"], RunFailedNotice["error"]["kind"]]>([
    ["is refused", async () => ok({ kind: "failed", error: frameworkError.validation("review", "the DAG changed while the run waited", "resume") }), "validation"],
    ["throws past its port", async () => { throw new Error("SECRET-CANARY-7f3a"); }, "node-crash"],
  ])("an approved run whose resume %s before the approval is read sends the notice too", async (_how, resumed, kind) => {
    const dag = reviewThenSave(ok("saved"));
    const world = setup(dag, { executor: resumingWith(dag, resumed) });
    const runId = await approved(world);

    expect(world.store.runs.get(runId)?.approvals).toEqual([]);
    expect(world.notif.failed).toEqual([{ ...FAILURE_NOTICE, runId, error: { kind, message: "An unexpected error occurred" } }]);
  });

  it("a run that completes, and one that fails before any review, send none", async () => {
    const completed = setup(reviewThenSave(ok("saved")));
    await approved(completed);
    const unreviewed = setup(defineDag({
      id: "test-dag",
      nodes: { save: makeNode("save", { run: async () => err(CRASH) }) },
      edges: [{ from: DAG_INPUT, to: "save" }],
      outputNodeId: "save",
    }));
    const runId = await startRunOrThrow(unreviewed.service);
    await unreviewed.queue.drain();

    expect(unreviewed.store.runs.get(runId)?.status.kind).toBe("failed");
    expect([...completed.notif.failed, ...unreviewed.notif.failed]).toEqual([]);
  });

  it("a notice that cannot be delivered, or a record that cannot be read for it, is logged and changes nothing", async () => {
    const run = async (breaks: "delivery" | "read") => {
      const diagnostics = recordingAudit(() => 0);
      const store = inMemoryRunStore();
      const queue = inMemoryRunQueue(store.acquireLease);
      const reviews = recordingNotifier();
      const settled = (runId: RunId): boolean => store.runs.get(runId)?.status.kind === "failed";
      const service = createTestService({
        runStore: {
          ...store.port,
          get: async (id) => (breaks === "read" && settled(id) ? err({ kind: "redis-unavailable", operation: "GET run" }) : store.port.get(id)),
        },
        runQueue: queue.port, decisions: inMemoryDecisionStore().port, tenant: TENANT, logger: diagnostics.port,
        notifier: { notify: async (n) => (n.kind === "run-failed" ? err({ kind: "notification-failed", operation: "Teams webhook POST returned HTTP 503" }) : reviews.port.notify(n)) },
        executor: realExecutor(reviewThenSave(err(CRASH))), clock: () => 1_000, newRunId: () => mkRunId("untold-run"),
      });
      queue.setProcessor(service.processRun);
      const runId = await startRunOrThrow(service);
      await queue.drain();
      await service.decide(runId, "review" as NodeId, { kind: "approve" });
      expect(await service.processRun(store.acquireLease(runId))).toEqual(ok(undefined));
      expect(store.runs.get(runId)?.status).toEqual({ kind: "failed", error: CRASH });
      return diagnostics.records.filter((r) => r.message !== "hitl: run failed").map(({ level, message, data }) => ({ level, message, data }));
    };

    expect(await run("delivery")).toEqual([
      { level: "error", message: "hitl: failed-run notice delivery failed", data: { runId: mkRunId("untold-run"), dagId: "test-dag", ownerTeam: "test-team", error: expect.stringContaining("HTTP 503") } },
    ]);
    expect(await run("read")).toEqual([
      {
        level: "error",
        message: "hitl: ended run could not be read — its owner team is not told if it failed",
        data: { runId: mkRunId("untold-run"), error: "redis-unavailable" },
      },
    ]);
  });
});

describe("HITL run service — a review nobody decides in time (ADR-0137)", () => {
  const REVIEW = "review" as NodeId;
  const EXPIRED = { kind: "failed", error: { kind: "review-expired", nodeId: REVIEW } } as const;
  /** The store stamps every status at 1 000 ms, so the review is open until this instant. */
  const CLOSES_AT = 1_000 + RUN_TTL;

  /** A run parked at its review by a service whose clock the test moves. */
  const parked = async (extra: { readonly logger?: LogPort; readonly executor?: RunExecutorPort } = {}) => {
    let now = 1_000;
    let reviewed = 0;
    const world = setup(twoWaveDag({ onReview: () => { reviewed += 1; } }), { ...extra, clock: () => now });
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    const status = () => world.store.runs.get(runId)?.status;
    expect(status()?.kind).toBe("suspended");
    const sweepAt = async (at: number) => {
      now = at;
      const swept = await world.service.reconcileActiveRuns();
      await world.queue.drain();
      return swept;
    };
    const wake = () => world.service.processRun(world.store.acquireLease(runId));
    const setNow = (at: number) => { now = at; };
    return { ...world, runId, status, setNow, sweepAt, wake, reviewed: () => reviewed };
  };

  it("stays open until its window has passed; then the run fails, leaves the active runs, and its owner team is told once", async () => {
    const { runId, status, sweepAt, wake, reviewed, store, notif, service } = await parked();
    const reviewedAtPark = reviewed();

    expect(await sweepAt(CLOSES_AT - 1)).toEqual(ok([]));
    expect(status()?.kind).toBe("suspended");

    expect(await sweepAt(CLOSES_AT)).toEqual(ok([{ kind: "woken", runId }]));
    expect(status()).toEqual(EXPIRED);
    expect(store.active.has(runId)).toBe(false);
    expect(reviewed()).toBe(reviewedAtPark);

    expect(await wake()).toEqual(ok(undefined));
    expect(await sweepAt(CLOSES_AT + 1)).toEqual(ok([]));
    expect(notif.failed).toEqual([{
      kind: "run-failed", runId, dagId: "test-dag" as DagId, ownerTeam: OWNER_TEAM,
      error: { kind: "review-expired", message: "Nobody decided this run's review in time, so the run ended." },
    }]);
    expect(await service.decide(runId, REVIEW, { kind: "approve" })).toMatchObject({ ok: true, value: { outcome: "not-pending" } });
    expect(status()).toEqual(EXPIRED);
  });

  it("closes at the deadline its gate asked for, which the status and the reviewer's read name (ADR-0144)", async () => {
    const decideWithinMs = asReviewWindowMs(60_000)!;
    const { runId, status, sweepAt, service } = await parked({ executor: realExecutor(twoWaveDag(), { decideWithinMs }) });
    expect(status()).toMatchObject({ kind: "suspended", decideWithinMs, reviewWindowMs: decideWithinMs });
    expect(await service.getRun(runId)).toMatchObject({ ok: true, value: { openUntil: 61_000 } });
    expect(await service.readReview(runId, ADMIN_IDENTITY)).toMatchObject({ value: { review: { openUntil: 61_000 } } });
    expect(await service.listOpenReviews(ADMIN_IDENTITY)).toMatchObject({ value: [{ openUntil: 61_000 }] });

    await sweepAt(60_999);
    expect(status()?.kind).toBe("suspended");
    await sweepAt(61_000);
    expect(status()).toEqual(EXPIRED);
  });

  it("a wake before the deadline its gate asked for leaves the review open to a decision; the same wake at the deadline ends the run", async () => {
    const executor = realExecutor(twoWaveDag(), { decideWithinMs: asReviewWindowMs(60_000)! });
    const [inTime, late] = [await parked({ executor }), await parked({ executor })];

    inTime.setNow(60_999);
    expect(await inTime.wake()).toEqual(ok(undefined));
    expect(inTime.status()?.kind).toBe("suspended");
    expect(await inTime.service.decide(inTime.runId, REVIEW, { kind: "approve" })).toMatchObject({ value: { outcome: "accepted" } });

    late.setNow(61_000);
    expect(await late.wake()).toEqual(ok(undefined));
    expect(late.status()).toEqual(EXPIRED);
    expect(await late.service.decide(late.runId, REVIEW, { kind: "approve" })).toMatchObject({ value: { outcome: "not-pending" } });
  });

  it("a decision made while the review was open still counts, however late the run gets to it", async () => {
    const { runId, status, setNow, sweepAt, service, queue, notif } = await parked();
    setNow(1_000);
    expect(await service.decide(runId, REVIEW, { kind: "approve" })).toMatchObject({ value: { outcome: "accepted" } });
    queue.pending.length = 0; // its wakeup is lost
    await sweepAt(CLOSES_AT * 2);
    expect(status()?.kind).toBe("completed");
    expect(notif.failed).toEqual([]);
  });

  it("a decision at or after its window's end is not-pending, even before the sweep, and changes nothing (#232)", async () => {
    for (const at of [CLOSES_AT, CLOSES_AT + 1]) {
      const { runId, status, setNow, service, queue, notif } = await parked();
      setNow(at);
      expect(await service.decide(runId, REVIEW, { kind: "approve" })).toMatchObject({ ok: true, value: { outcome: "not-pending" } });
      expect(status()?.kind).toBe("suspended");
      expect(queue.pending).toEqual([]);
      expect(notif.failed).toEqual([]);
    }
  });

  it("reading the review at or after its window's end is not-pending, and audits no read (#232)", async () => {
    const { runId, setNow, service } = await parked();
    setNow(CLOSES_AT);
    expect(await service.readReview(runId, ADMIN_IDENTITY)).toMatchObject({ ok: true, value: { outcome: "not-pending" } });
  });

  it("a gate that cannot be closed, and a run that cannot be settled, are left for the next pass, which ends it", async () => {
    const down: HostError = { kind: "redis-unavailable", operation: "test" };
    const { runId, status, sweepAt, wake, dec, store, notif } = await parked();
    await sweepAt(CLOSES_AT - 1);
    const { close } = dec.port;
    const { setStatus } = store.port;

    dec.port.close = async () => err(down);
    expect(await sweepAt(CLOSES_AT)).toEqual(ok([{ kind: "woken", runId }]));
    expect(await wake()).toEqual(err(down));
    dec.port.close = close;
    store.port.setStatus = async () => err(down);
    expect(await wake()).toEqual(err(down));
    expect(status()?.kind).toBe("suspended");
    expect(notif.failed).toEqual([]);

    store.port.setStatus = setStatus;
    await sweepAt(CLOSES_AT);
    expect(status()).toEqual(EXPIRED);
    expect(notif.failed).toHaveLength(1);
  });

  it("the owner team is told before the card is changed: the notice is sent once, and a slow card edit must not delay it", async () => {
    const { sweepAt, notif, runId } = await parked();
    const toldByThen: number[] = [];
    const shown: unknown[] = [];
    Object.assign(notif.port, { showExpired: async (gate: unknown) => { toldByThen.push(notif.failed.length); shown.push(gate); } });
    await sweepAt(CLOSES_AT);
    expect(toldByThen).toEqual([1]);
    expect(shown).toEqual([{ runId, nodeId: REVIEW }]);
  });

  it.each<[string, HumanReviewNotifierPort["showExpired"], readonly string[]]>([
    ["cannot change what it sent", undefined, []],
    ["throws", async () => { throw new Error("boom"); }, ["hitl: a closed review could not be shown where it was delivered"]],
  ])("a transport that %s does not keep the run from ending, or its team from hearing of it", async (_how, showExpired, alsoLogged) => {
    const diagnostics = recordingAudit(() => 0);
    const { runId, status, sweepAt, notif } = await parked({ logger: diagnostics.port });
    Object.assign(notif.port, { showExpired });
    await sweepAt(CLOSES_AT);
    expect(status()).toEqual(EXPIRED);
    expect(notif.failed).toHaveLength(1);
    expect(diagnostics.records.map((r) => r.message)).toEqual(["hitl: nobody decided the review in time — the run ended", ...alsoLogged]);
    expect(diagnostics.records[0]?.data).toEqual({ runId, dagId: "test-dag", nodeId: REVIEW });
  });
});

// ---------------------------------------------------------------------------
// maxQueuedRuns admission gate (ADR-0074)
// ---------------------------------------------------------------------------

describe("HitlRunService — per-tenant maxQueuedRuns gate (ADR-0074)", () => {
  const gateService = (maxQueuedRuns: number | undefined) => {
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const dec = inMemoryDecisionStore();
    const notif = recordingNotifier();
    let counter = 0;
    const service = createTestService({
      runStore: store.port,
      runQueue: queue.port,
      decisions: dec.port,
      tenant: TENANT,
      ...(maxQueuedRuns !== undefined ? { maxQueuedRuns } : {}),
      notifier: notif.port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId(`run-${++counter}`),
    });
    return { service, store };
  };

  it("refuses startRun with `tenant-over-quota` once the active-run count reaches maxQueuedRuns", async () => {
    const { service } = gateService(2);
    expect((await service.start()).ok).toBe(true);
    expect((await service.start()).ok).toBe(true);
    // At the ceiling (2 outstanding) — the third is refused, scoped to this tenant.
    const third = await service.start();
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.error.kind).toBe("tenant-over-quota");
      if (third.error.kind === "tenant-over-quota") {
        expect(third.error.tenant).toBe(TENANT);
        expect(third.error.retryAfterSeconds).toBeGreaterThan(0);
      }
    }
  });

  it("frees a slot when a run settles terminal — a subsequent startRun is admitted again", async () => {
    const { service, store } = gateService(1);
    const first = await service.start();
    expect(first.ok).toBe(true);
    // At the ceiling of 1 — the next is refused.
    expect((await service.start()).ok).toBe(false);
    // Settle the first run terminal → it leaves the active index → a slot frees.
    if (first.ok) {
      const lease = store.acquireLease(first.value.runId);
      await store.port.setStatus(lease, { kind: "running" });
      await store.port.setStatus(lease, { kind: "completed", output: 1 });
    }
    expect((await service.start()).ok).toBe(true);
  });

  it("a suspended (parked-at-gate) run still occupies a slot — it is non-terminal", async () => {
    const { service, store } = gateService(1);
    const first = await service.start();
    expect(first.ok).toBe(true);
    if (first.ok) {
      const lease = store.acquireLease(first.value.runId);
      await store.port.setStatus(lease, { kind: "running" });
      await store.port.setStatus(lease, { kind: "suspended", nodeId: "g" as NodeId, prompt: nonEmptyString("p") });
    }
    // Still at the ceiling — a parked run is outstanding, so the next is refused.
    expect((await service.start()).ok).toBe(false);
  });

  it("UNSET maxQueuedRuns means unlimited — the gate never fires (backwards compatible)", async () => {
    const { service } = gateService(undefined);
    for (let i = 0; i < 5; i++) {
      expect((await service.start()).ok).toBe(true);
    }
  });
});

describe("HitlRunService — startRun when establishment does not establish", () => {
  /** A service whose run-authority owner answers every establishment with `failure`, persisting nothing. */
  const establishingAs = (failure: EstablishForRecordFailure) => {
    const store = inMemoryRunStore();
    const queue = inMemoryRunQueue(store.acquireLease);
    const service = createTestService({
      runStore: store.port,
      runQueue: queue.port,
      decisions: inMemoryDecisionStore().port,
      tenant: TENANT,
      notifier: recordingNotifier().port,
      executor: realExecutor(oneNodeDag()),
      clock: () => 1_000,
      newRunId: () => mkRunId("run-refused"),
      runAuthority: { ...BINDING_RUN_AUTHORITY, lifecycle: { ...BINDING_RUN_AUTHORITY.lifecycle, establishForRecord: async () => err(failure) } },
    });
    return { service, store, queue };
  };

  it("a refused establishment answers run-authority-refused naming the refusal: no record created, no wakeup", async () => {
    const refusal: EstablishmentRefusal = { kind: "delegation-not-established", reason: "refused" };
    const { service, store, queue } = establishingAs({ kind: "refused", refusal });

    expect(await service.start()).toEqual(err({ kind: "run-authority-refused", refusal }));
    expect(store.runs.size).toBe(0);
    expect(store.active.size).toBe(0);
    expect(queue.pending).toEqual([]);
  });

  it("a failed persist answers the store's own error unchanged: no wakeup", async () => {
    const storeError: HostError = { kind: "redis-unavailable", operation: "SET run" };
    const { service, store, queue } = establishingAs({ kind: "persist-failed", error: storeError });

    expect(await service.start()).toEqual(err(storeError));
    expect(store.runs.size).toBe(0);
    expect(queue.pending).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Reading what is under review (ADR-0123)
// ---------------------------------------------------------------------------

describe("HITL run service — reading the output under review (ADR-0123)", () => {
  /** Far longer than a card shows, with values plain JSON has no form for. */
  const LONG_OUTPUT = { lines: Array.from({ length: 500 }, (_, i) => `line ${i} of the draft`), byDay: new Map([["2026-12-23", 2]]) };

  const gatedDag = (): DagDef =>
    defineDag({
      id: "test-dag",
      nodes: { review: makeNode("review", { humanReview: { prompt: nonEmptyString("Approve the draft?") }, run: async () => ok(LONG_OUTPUT) }) },
      edges: [{ from: DAG_INPUT, to: "review" }],
      outputNodeId: "review",
    });

  const parked = async (extra: { readonly logger?: LogPort } = {}) => {
    const audit = recordingAudit(() => 0);
    const world = setup(gatedDag(), { audit: audit.port, ...extra });
    const runId = await startRunOrThrow(world.service);
    await world.queue.drain();
    return { ...world, audit, runId };
  };

  it("shows a member of the owning team the whole output, the prompt and who the step acts as, and audits the read without the output", async () => {
    const { service, audit, runId, dec } = await parked();
    const opening = unwrap(await dec.port.getOpening(runId, "review" as NodeId))!;
    const read = await service.readReview(runId, BOB_IDENTITY);
    expect(read).toEqual(ok({
      outcome: "shown",
      review: {
        runId, dagId: "test-dag" as DagId, nodeId: "review" as NodeId, opening,
        prompt: nonEmptyString("Approve the draft?"),
        openUntil: epochMsOf(1_000 + RUN_TTL),
        executesAs: { kind: "unbrokered" }, output: LONG_OUTPUT,
      },
    }));
    expect(audit.records.map(({ message, data }) => [message, data])).toEqual([
      ["hitl-review-read", { runId, atMs: epochMsOf(1_000), approver: BOB, outcome: "shown", nodeId: "review" as NodeId }],
    ]);
  });

  it("lists the review to its own team, as it is read, until it is decided (ADR-0142)", async () => {
    const { service, audit, runId, dec } = await parked();
    const opening = unwrap(await dec.port.getOpening(runId, "review" as NodeId))!;
    expect(await service.listOpenReviews(BOB_IDENTITY)).toMatchObject({ ok: true, value: [{ runId, nodeId: "review", opening, prompt: "Approve the draft?" }] });
    expect(await service.listOpenReviews(OUTSIDER_IDENTITY)).toEqual(ok([]));
    expect(audit.records).toEqual([]);
    await service.decide(runId, "review" as NodeId, { kind: "approve" });
    expect(await service.listOpenReviews(BOB_IDENTITY)).toEqual(ok([]));
  });

  it("refuses a caller who may not decide the gate, reading no checkpoint, and audits the refusal", async () => {
    const { service, audit, runId, store } = await parked();
    store.runs.set(runId, { ...store.runs.get(runId)!, checkpoint: "never read" });
    const read = await service.readReview(runId, OUTSIDER_IDENTITY);
    expect(read).toMatchObject({ ok: true, value: { outcome: "unauthorized" } });
    expect(audit.records.map((r) => r.data)).toEqual([{ runId, atMs: epochMsOf(1_000), approver: OUTSIDER, outcome: "unauthorized" }]);
  });

  it("has nothing to show before the gate, after it, or for an unknown run, and audits none of them", async () => {
    const { service, queue, audit, runId } = await parked();
    const queued = await startRunOrThrow(service);
    expect(await service.readReview(queued, ALICE_IDENTITY)).toMatchObject({ ok: true, value: { outcome: "not-pending" } });
    queue.pending.length = 0;
    await service.decide(runId, "review" as NodeId, { kind: "approve" });
    await queue.drain();
    audit.records.length = 0;
    expect(await service.readReview(runId, ALICE_IDENTITY)).toMatchObject({ ok: true, value: { outcome: "not-pending" } });
    expect(await service.readReview(mkRunId("ghost"), ALICE_IDENTITY)).toEqual(ok({ outcome: "run-unknown" }));
    expect(audit.records).toEqual([]);
  });

  it("an unreadable checkpoint is an error, logged with its detail and not audited", async () => {
    const logged = recordingAudit(() => 0);
    const { service, audit, runId, store } = await parked({ logger: logged.port });
    store.runs.set(runId, { ...store.runs.get(runId)!, checkpoint: "{" });
    logged.records.length = 0;
    expect(await service.readReview(runId, ALICE_IDENTITY)).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
    expect(logged.records).toMatchObject([{ level: "error", message: "hitl: review read failed", data: { runId, error: "internal-invariant-violated" } }]);
    expect(audit.records).toEqual([]);
  });

  it("ADR-0139: a decision naming the review that was read does not count for the output of a run sent back to the same gate", async () => {
    let drafts = 0;
    const dag = defineDag({
      id: "test-dag",
      nodes: {
        draft: makeNode("draft", { run: async () => ok(`draft ${++drafts}`) }),
        review: makeNode("review", { humanReview: { prompt: nonEmptyString("Send it?") }, run: async (draft) => ok(draft) }),
      },
      edges: [{ from: DAG_INPUT, to: "draft" }, { from: "draft", to: "review" }],
      outputNodeId: "review",
    });
    const { service, queue } = setup(dag);
    const runId = await startRunOrThrow(service);
    const reviewed = async () => {
      await queue.drain();
      const answer = unwrap(await service.readReview(runId, ALICE_IDENTITY));
      if (answer.outcome !== "shown") throw new Error(`the review is ${answer.outcome}`);
      return answer.review;
    };
    const decide = async ({ nodeId, opening }: GateReview, action: HumanAction) =>
      unwrap(await service.recordApproval(runId, { channel: "http", identity: ALICE_IDENTITY, gate: { kind: "opening", nodeId, opening }, action })).outcome;

    const first = await reviewed();
    expect(first.output).toBe("draft 1");
    expect(await decide(first, { kind: "reroute", targetNodeId: "draft" as NodeId })).toBe("accepted");
    const second = await reviewed();
    expect(second.output).toBe("draft 2");
    expect(await decide(first, { kind: "approve" })).toBe("not-pending");
    expect(await reviewed()).toEqual(second);
    expect(await decide(second, { kind: "approve" })).toBe("accepted");
    await queue.drain();
    expect(unwrap(await service.getRun(runId))?.record.status).toEqual({ kind: "completed", output: "draft 2" });
  });

  describe("over a store that answers something else than the status said", () => {
    const twoGates = (): DagDef =>
      defineDag({
        id: "test-dag",
        nodes: {
          first: makeNode("first", { humanReview: { prompt: nonEmptyString("First?") }, run: async () => ok("first-out") }),
          second: makeNode("second", { humanReview: { prompt: nonEmptyString("Second?") }, run: async () => ok("second-out") }),
        },
        edges: [{ from: DAG_INPUT, to: "first" }, { from: "first", to: "second" }],
        outputNodeId: "second",
      });

    /** The run's views at its first gate, its second and completed, with the record stored at each. */
    const stages = async () => {
      const { service, store, queue } = setup(twoGates());
      const runId = await startRunOrThrow(service);
      const stage = async () => {
        await queue.drain();
        return { view: unwrap(await service.getRun(runId))!, record: store.runs.get(runId)! };
      };
      const first = await stage();
      await service.decide(runId, "first" as NodeId, { kind: "approve" });
      const second = await stage();
      await service.decide(runId, "second" as NodeId, { kind: "approve" });
      return { runId, first, second, done: await stage() };
    };

    type Stage = Awaited<ReturnType<typeof stages>>["first"];

    const opened = (opening: string) => ok(unwrap(parseReviewOpening(opening)));

    /** Reads with the given answers, in order; the last one repeats. */
    const read = async (
      runId: RunId,
      views: readonly (Stage["view"] | null)[],
      stored: readonly Result<RunRecord | null, HostError>[],
      openings: readonly Result<ReviewOpening | null, HostError>[] = [opened("opening-1")],
    ) => {
      const inOrder = <T,>(answers: readonly T[]) => { let i = 0; return () => answers[Math.min(i++, answers.length - 1)]!; };
      const nextView = inOrder(views.map((view) => ok(view)));
      const nextStored = inOrder(stored);
      const nextOpening = inOrder(openings);
      const reads: string[] = [];
      const [logger, audit] = [recordingAudit(() => 0), recordingAudit(() => 0)];
      const reader: ReviewReader = {
        runStore: { get: async () => { reads.push("output"); return nextStored(); } },
        decisions: {
          getOpening: async () => { reads.push("opening"); return nextOpening(); },
        },
        viewRun: async () => nextView(), logger: logger.port, audit: audit.port,
      };
      const answer = await readReview(reader, runId, ALICE_IDENTITY, ok(epochMsOf(1_000)));
      return { answer, reads, logged: logger.records.length, audited: audit.records.length };
    };

    it("a run that moved to its next gate shows that gate's output under that gate's prompt", async () => {
      const { runId, first, second } = await stages();
      const { answer, audited } = await read(runId, [first.view, second.view], [ok(second.record)]);
      expect(answer).toMatchObject({ ok: true, value: { outcome: "shown", review: { nodeId: "second", prompt: "Second?", output: "second-out" } } });
      expect(audited).toBe(1);
    });

    it("a run rerouted back into the same gate is read again, not called torn", async () => {
      const { runId, first, second } = await stages();
      const again = { ...first.view, record: { ...first.view.record, updatedAtMs: unwrap(tryRunTimestampMs(2_000)) } } as Stage["view"];
      const { answer } = await read(runId, [first.view, again], [ok(second.record), ok(first.record)]);
      expect(answer).toMatchObject({ ok: true, value: { outcome: "shown", review: { nodeId: "first", output: "first-out" } } });
    });

    it("ADR-0139: names the opening read before the output, and each time it reads again", async () => {
      const { runId, first, second } = await stages();
      const { answer, reads } = await read(runId, [first.view, second.view], [ok(second.record)], [opened("opening-1"), opened("opening-2")]);
      expect(answer).toMatchObject({ ok: true, value: { outcome: "shown", review: { nodeId: "second", opening: "opening-2" } } });
      expect(reads).toEqual(["opening", "output", "opening", "output"]);
    });

    it("a gate that closed under an unchanged status has nothing pending, and its output is not read", async () => {
      const { runId, first } = await stages();
      expect(await read(runId, [first.view], [ok(first.record)], [ok(null)])).toEqual({
        answer: ok({ outcome: "not-pending", view: first.view }), reads: ["opening", "opening"], logged: 0, audited: 0,
      });
    });

    it("a gate that was consumed since the status was read shows the review open now", async () => {
      const { runId, first, second } = await stages();
      const { answer, audited } = await read(runId, [first.view, second.view], [ok(second.record)], [ok(null), opened("opening-2")]);
      expect(answer).toMatchObject({ ok: true, value: { outcome: "shown", review: { nodeId: "second", opening: "opening-2", output: "second-out" } } });
      expect(audited).toBe(1);
    });

    it("an opening that cannot be read is an error, logged and not audited", async () => {
      const { runId, first } = await stages();
      const down = err<HostError>({ kind: "redis-unavailable", operation: "GET pending" });
      expect(await read(runId, [first.view], [ok(first.record)], [down])).toEqual({ answer: down, reads: ["opening"], logged: 1, audited: 0 });
    });

    it("a run that completed, or is gone, has nothing pending", async () => {
      const { runId, first, done } = await stages();
      expect((await read(runId, [first.view, done.view], [ok(done.record)])).answer).toEqual(ok({ outcome: "not-pending", view: done.view }));
      expect(await read(runId, [first.view], [ok(null)])).toMatchObject({ answer: ok({ outcome: "run-unknown" }), logged: 0, audited: 0 });
    });

    it("an unchanged status over a checkpoint elsewhere is a torn record, never an empty review", async () => {
      const { runId, first, second } = await stages();
      const { answer, logged, audited } = await read(runId, [first.view], [ok(second.record)]);
      expect(answer).toMatchObject({ ok: false, error: { kind: "internal-invariant-violated" } });
      expect([logged, audited]).toEqual([1, 0]);
    });

    it("a store that fails is that failure, logged once and not audited, never 'nothing pending'", async () => {
      const { runId, first } = await stages();
      const outage: HostError = { kind: "redis-unavailable", operation: "GET" };
      expect(await read(runId, [first.view], [err(outage)])).toEqual({ answer: err(outage), reads: ["opening", "output"], logged: 1, audited: 0 });
    });
  });
});
