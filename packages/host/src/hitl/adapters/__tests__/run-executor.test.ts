// run-executor.test.ts — production RunExecutor (ADR-0060). Drives the REAL
// `createRunExecutor` over the REAL framework resumable kernel with an in-memory
// SharedInfra + RegisteredDag (ports-and-adapters fakes, no Redis/BullMQ/network).
//
// Covers what the service-level fakes can't:
//   - the channel split: permanent run failures and post-transition checkpoint
//     failures are `ok({ kind: "failed" })` so the service settles them without
//     replaying the prior durable checkpoint;
//   - `toFrameworkError` cause-unwrapping (a thrown error carrying a
//     `FrameworkError` cause surfaces that cause verbatim);
//   - the AbortController slice-timeout wiring: the slice is bounded by
//     `registered.config.timeout`; an over-long slice aborts and maps to `failed`.

import { describe, it, expect } from "bun:test";
import { createInMemorySpendLedger } from "../../../adapters/spend-ledger-memory.js";
import { z } from "zod";
import { markTeam } from "../../../domain/auth.js";
import {
  ok,
  err,
  toJson,
  defineDag,
  withHumanReview,
  dagFingerprint,
  DAG_INPUT,
  noopTracer, noopObserver,
  gitSha,
  nodeId,
  EXECUTOR_NODE_ID,
  tokensOnly,
  DEFAULT_FAN_CONCURRENCY_CAP,
  fanConcurrencyCap,
  createFetchNode,
  createLlmNode,
  createMapNode,
  frameworkError,
  mapIndex,
  nonEmptyString,
  authorityChangedError,
  CUSTODY_REAUTHORIZATION_REASONS,
  federationRejectedCause,
  REAUTHORIZATION_REASONS,
  runId,
  asReviewWindowMs,
} from "@fuguejs/framework";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import type {
  NodeId,
  DagDef,
  DagId,
  NodeContext,
  NodeDef,
  LlmClient,
  Capability,
  FrameworkError,
  CapabilityBroker,
  AuthorityChangedCapability,
  FanFailureCauses,
  FanRefusal,
  IndexedError,
} from "@fuguejs/framework";
import type { RedisPort, SharedInfra } from "../../../ports.js";
import { createMemoryRedis } from "../../../adapters/__tests__/fixtures/memory-redis.js";
import type { RegisteredDag } from "../../../domain/registry.js";
import { collectLogs } from "../../../adapters/__tests__/fixtures/log-capture.js";
import { DEFAULT_HOST_TIMEOUT_DEFAULTS } from "../../../domain/dag-factory.js";
import { tryRunTimestampMs } from "../../types.js";
import { CA_CLAIMS } from "../../../domain/__tests__/fixtures/claims-challenge.js";
import type { QueuedRunRecord, RunTimestampMs } from "../../types.js";
import type {
  BoundAuthority,
  BrokeringNow,
  CapabilityCatalog,
  EntraLeg,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
  RunAuthority,
} from "../../../domain/run-authority-contract.js";
import type { AgentClientId } from "../../../domain/auth.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { durationOfSeconds, epochMsOf } from "../../../domain/duration.js";
import { openDelegationWindow } from "../../../domain/delegated-custody.js";
import { parseCustodySeconds } from "../../../domain/__tests__/fixtures/custody-seconds.js";
import { delegatedAccessOf } from "../../__tests__/fixtures/delegated-access.js";
import { boundAs } from "../../../domain/__tests__/fixtures/admitted-run.js";
import { accessOf, unbrokeredAccessOf } from "../../../domain/run-access.js";
import { originOf } from "../../../domain/run-authority-views.js";
import { createRunAuthorityLifecycle } from "../../../adapters/run-authority-lifecycle.js";
import type { RunExecutionJob } from "../../ports.js";
import { makeRunStoreJobLike } from "../../run-store-job.js";
import type { RunStoreJob } from "../../run-store-job.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../run-store.js";
import { createRunExecutor, isReauthorizationRequired, toSettledOutcome, UNMAPPED_AGENT_CLIENT, type ReauthorizationRequiredError } from "../run-executor.js";

/** The executor deps a test varies: everything but the required operator fan cap, with the owner optional. */
type ExecutorTestDeps = Omit<Parameters<typeof createRunExecutor>[0], "fanConcurrencyCap" | "runAuthority"> & {
  readonly runAuthority?: Parameters<typeof createRunExecutor>[0]["runAuthority"];
};

/**
 * The executor under test, at the host default operator fan cap (8) and, by
 * default, under the real unbrokered owner. The required cap is stated once
 * here; the one test that varies it calls `createRunExecutor` directly.
 */
const makeExecutor = (deps: ExecutorTestDeps) =>
  createRunExecutor({ fanConcurrencyCap: DEFAULT_FAN_CONCURRENCY_CAP, runAuthority: UNBROKERED_OWNER, ...deps });

// ── in-memory SharedInfra ─────────────────────────────────────────────────────

const stubLlm: LlmClient = {
  chat: async () => ({ content: "", usage: { inputTokens: 0, outputTokens: 0 } }),
} as unknown as LlmClient;

const sharedInfra = (): SharedInfra => ({
  llm: stubLlm,
  llmPricingModel: { kind: "request" },
  redis: createMemoryRedis().port,
  spendLedger: createInMemorySpendLedger(),
  tracer: noopTracer,
  observer: noopObserver,
  contentFilter: null,
  prompts: null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  capabilities: [],
});

/**
 * Infra whose capability read throws `thrown` — a context-build (setup) fault.
 * makeNodeContext reads capabilities lazily, so the getter's throw surfaces
 * as a bare (no-cause) error out of createNodeContextForDag.
 */
const infraFailingWith = (thrown: unknown): SharedInfra => ({
  ...sharedInfra(),
  get capabilities(): never { throw thrown; },
});

// ── DAG + RegisteredDag fixtures ──────────────────────────────────────────────

const noopRun = async (_i: unknown, _c: NodeContext) => ok(undefined as unknown);

type TestNodeDef = NodeDef<
  unknown,
  unknown,
  FrameworkError,
  readonly Capability[]
>;

const makeNode = (id: string, overrides: Partial<TestNodeDef> = {}): TestNodeDef => ({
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

const singleNodeDag = (run: TestNodeDef["run"]): DagDef =>
  defineDag({
    id: "exec-dag",
    nodes: { only: makeNode("only", { run }) },
    edges: [{ from: DAG_INPUT, to: "only" }],
    outputNodeId: "only",
  });

/** A DAG whose node gives no review a deadline. */
const UNGATED = singleNodeDag(async () => ok("x"));

/**
 * `dag` as the registry holds it, its cache and checkpoint TTLs the host
 * defaults a DAG with no overrides runs under: the registration parsers admit
 * only positive TTLs, and Redis refuses an EX of 0.
 */
const registered = (dag: DagDef, timeout = 30_000): RegisteredDag => ({
  id: dag.id as DagId,
  team: markTeam("eng"),
  route: "/dags/exec-dag/run",
  dag,
  inputSchema: z.unknown(),
  config: {
    timeout,
    maxConcurrency: 10,
    cacheTtlMs: DEFAULT_HOST_TIMEOUT_DEFAULTS.defaultCacheTtlMs,
    checkpointTtlMs: DEFAULT_HOST_TIMEOUT_DEFAULTS.defaultCheckpointTtlMs,
  },
  meta: { description: "t", version: "1.0.0" },
  loadedAt: 1,
  sha: gitSha("abc123"),
  status: { kind: "healthy" },
  modulePath: "/tmp/dags/eng/exec-dag/dag.ts",
  prompts: new Map(),
});

// ── The run-authority owner a slice runs under ────────────────────────────────

const silentLog = { info: () => {}, warn: () => {}, error: () => {} };

/** The unbrokered authority a run of the admin's carries on an unbrokered host. */
const UNBROKERED: RunAuthority = { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) };

/** The recorded authority of run-1, bound to its record's run id. */
const boundOf = (authority: RunAuthority = UNBROKERED): BoundAuthority => boundAs(runId("run-1"), authority);

const EXEC_AGENT = "fugue-agent-exec" as AgentClientId;
const USERS_READ = "msgraph:users.read";
const catalogOf = (entries: Record<string, unknown>): CapabilityCatalog => {
  const parsed = parseCapabilityCatalog(entries);
  if (!parsed.ok) throw new Error("test catalog");
  return parsed.value;
};
/** The catalog admission classified against: users.read an app capability on Graph. */
const ADMITTED_CATALOG = catalogOf({ [USERS_READ]: { authority: "app", resource: "graph" } });
const brokeredOver = (catalog: CapabilityCatalog): BrokeringNow =>
  ({ kind: "brokered", catalog, entra: { kind: "dark" } as unknown as EntraLeg });

/** The agent's app authority as admission decided it under `catalog` for `requires`. */
const agentAuthority = (requires: readonly string[], catalog: CapabilityCatalog = ADMITTED_CATALOG): RunAuthority => {
  const classified = classifyCapabilities(catalog, requires.map((capability) => ({ nodeId: nodeId("only"), capability })));
  if (!classified.ok) throw new Error("test classification");
  const access = accessOf(classified.value);
  if (access.kind !== "app") throw new Error("an app access expected");
  return { kind: "agent", agentClientId: EXEC_AGENT, access };
};

/**
 * The executor agent's delegated authority for users.read, admitted with
 * User.Read (delegatedAccessOf), its delegation window open from the epoch.
 */
const DELEGATED_USERS_READ: RunAuthority = {
  kind: "user-delegated",
  agentClientId: EXEC_AGENT,
  initiator: {
    realmSub: "user-123" as RealmSubject,
    entra: { oid: "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f" as EntraObjectId, tid: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9" as EntraTenantId },
  },
  access: delegatedAccessOf(USERS_READ, nodeId("only")),
  delegation: (() => {
    const cap = parseCustodySeconds(3_600, 3_600);
    if (!cap.ok) throw new Error("test custody cap");
    return openDelegationWindow(epochMsOf(0), durationOfSeconds(3_600), cap.value);
  })(),
};

/**
 * The real run-authority lifecycle under `brokering`, whose capability
 * authority hands every handle `broker`, recording each forRun. A slice never
 * establishes or releases, so those legs fail the test if reached.
 */
const ownerOver = (brokering: BrokeringNow, broker: CapabilityBroker = { mintFor: async () => ok({}), provides: () => false }) => {
  const forRuns: BoundAuthority[] = [];
  const unreachable = async (): Promise<never> => {
    throw new Error("a slice never establishes or releases");
  };
  const lifecycle = createRunAuthorityLifecycle({
    establish: unreachable,
    reestablish: unreachable,
    brokering,
    capabilityAuthority: {
      forRun: (bound) => {
        forRuns.push(bound);
        return { broker, origin: originOf(bound.authority) };
      },
    },
    custody: { delete: unreachable },
    logger: silentLog,
    now: () => epochMsOf(1),
  });
  return { lifecycle, forRuns };
};

const UNBROKERED_OWNER = ownerOver({ kind: "unbrokered" }).lifecycle;


const timestamp = (value: number): RunTimestampMs => {
  const parsed = tryRunTimestampMs(value);
  if (!parsed.ok) throw new Error(`invalid test timestamp: ${parsed.error}`);
  return parsed.value;
};

/** The admin's approval of a gate, delivered to the run's job as the service's review hook delivers one. */
const approveThrough = (job: Pick<RunStoreJob, "deliver">) => async ({ nodeId: gate }: { readonly nodeId: NodeId }) =>
  job.deliver(gate, { channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: epochMsOf(1) });

/** Seed a real checkpoint for `dag`+`input` and wrap it in a run-store-backed jobLike. */
const seedJobLike = async (
  dag: DagDef,
  input: unknown,
  opts: {
    readonly failCheckpoint?: boolean;
    readonly beforeCheckpointCommit?: () => Promise<void>;
  } = {},
) => {
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) throw new Error("compile failed");
  const checkpoint = toJson({
    state: compiled.value.initialState,
    context: persistDagContext(compiled.value.initialContext, dag, null),
  });
  const leases = createInMemoryRunLeaseAuthority();
  const store = createInMemoryRunStore(leases);
  const record: QueuedRunRecord = {
    runId: "run-1" as never,
    dagId: dag.id as DagId,
    ownerTeam: markTeam("eng"),
    input,
    authority: UNBROKERED,
    status: { kind: "queued" },
    checkpoint,
    createdAtMs: timestamp(1),
    updatedAtMs: timestamp(1),
  };
  await store.create(record);
  const lease = leases.acquire(record.runId, "test-owner");
  const runStore = opts.failCheckpoint
    ? { ...store, saveCheckpoint: async () => err({ kind: "redis-unavailable" as const, operation: "saveCheckpoint" }) }
    : opts.beforeCheckpointCommit !== undefined
      ? {
          ...store,
          saveCheckpoint: async (...args: Parameters<typeof store.saveCheckpoint>) => {
            await opts.beforeCheckpointCommit?.();
            return store.saveCheckpoint(...args);
          },
        }
      : store;
  const jl = makeRunStoreJobLike(runStore, lease, { checkpoint, approvals: [] });
  if (!jl.ok) throw new Error("jobLike build failed");
  return {
    ...jl.value,
    persistedCheckpoint: () => store._runs.get(record.runId)?.checkpoint ?? "",
  };
};

const runReq = (dag: DagDef, jobLike: RunExecutionJob, input: unknown) => ({
  runId: "run-1" as never,
  dagId: dag.id as DagId,
  input,
  authority: boundOf(),
  signal: new AbortController().signal,
  handover: new AbortController().signal,
  job: jobLike,
  onHumanReview: async () => ({ kind: "approve" }) as never,
  onDecisionConsumed: async () => {},
});

/** Run a healthy single-node DAG whose slice setup (the context build) throws `thrown`. */
const runWithSetupFault = async (thrown: unknown, logger?: ExecutorTestDeps["logger"]) => {
  const dag = singleNodeDag((async () => ok("x")) as never);
  const reg = registered(dag);
  const exec = makeExecutor({
    sharedInfra: infraFailingWith(thrown),
    getRegisteredDag: () => reg,
    agentClientMap: { "exec-dag": "fugue-agent-exec" },
    ...(logger !== undefined ? { logger } : {}),
  });
  return exec.run(runReq(dag, await seedJobLike(dag, null), null));
};

// ── tests ─────────────────────────────────────────────────────────────────────

describe("createRunExecutor — channel split (err vs failed)", () => {
  it("a DAG removed after durable acceptance settles as a non-retriable failed outcome", async () => {
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => undefined });
    const dag = singleNodeDag(noopRun as never);
    const jobLike = await seedJobLike(dag, null);

    const result = await exec.run(runReq(dag, jobLike, null));

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed") {
      expect(result.value.error.kind).toBe("node-crash");
      if (result.value.error.kind === "node-crash") {
        expect(result.value.error.retriability).toBe("non-retriable");
        expect(result.value.error.message).toContain("no longer registered");
      }
    }
  });

  it("seeds a checkpoint that knows the DAG's own registry prompts", async () => {
    const dag = defineDag({
      id: "exec-dag",
      nodes: {
        only: createLlmNode({
          id: "only", inputSchema: z.unknown(), outputSchema: z.unknown(), promptName: "greet", model: "m1", buildInput: () => ({}),
        }),
      },
      edges: [{ from: DAG_INPUT, to: "only" }],
      outputNodeId: "only",
    });
    const seedWith = async (template: string): Promise<string> => {
      const live = { ...registered(dag), prompts: new Map([["greet", template]]) };
      const seeded = await makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => live }).seedCheckpoint(dag.id as DagId, null);
      if (!seeded.ok) throw new Error("seed failed");
      return seeded.value;
    };
    const first = await seedWith("Hello");
    expect(await seedWith("Hello")).toBe(first);
    expect(await seedWith("Goodbye")).not.toBe(first);
  });

  it("rejects topology drift between initial seed and the first worker slice", async () => {
    const v1 = singleNodeDag((async () => ok("v1")) as never);
    let v2Runs = 0;
    const v2 = defineDag({
      id: "exec-dag",
      nodes: {
        first: makeNode("first", { run: (async () => { v2Runs += 1; return ok("first"); }) as never }),
        second: makeNode("second", { run: (async () => { v2Runs += 1; return ok("second"); }) as never }),
      },
      edges: [{ from: DAG_INPUT, to: "first" }, { from: "first", to: "second" }],
      outputNodeId: "second",
    });
    let live = registered(v1);
    const exec = makeExecutor({
      sharedInfra: sharedInfra(),
      getRegisteredDag: () => live,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const seeded = await exec.seedCheckpoint(v1.id as DagId, null);
    if (!seeded.ok) throw new Error("seed failed");
    expect(seeded.value).toContain(dagFingerprint(v1));

    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases);
    const record: QueuedRunRecord = {
      runId: "run-1" as never,
      dagId: v1.id as DagId,
      ownerTeam: markTeam("eng"),
      input: null,
      authority: UNBROKERED,
      status: { kind: "queued" },
      checkpoint: seeded.value,
      createdAtMs: timestamp(1),
      updatedAtMs: timestamp(1),
    };
    await store.create(record);
    const job = makeRunStoreJobLike(store, leases.acquire(record.runId), { checkpoint: seeded.value, approvals: [] });
    if (!job.ok) throw new Error("job build failed");
    live = registered(v2);

    const result = await exec.run(runReq(v2, job.value, null));

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed") {
      expect(result.value.error.kind).toBe("checkpoint-version-mismatch");
    }
    expect(v2Runs).toBe(0);
  });

  it("contains a throwing startSlice port inside the never-throw run boundary", async () => {
    const dag = singleNodeDag((async () => ok("unreachable")) as never);
    const reg = registered(dag);
    const exec = makeExecutor({
      sharedInfra: sharedInfra(),
      getRegisteredDag: () => reg,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const jobLike = await seedJobLike(dag, null);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const throwingJob: RunExecutionJob = {
      ...jobLike,
      startSlice: async () => { throw revoked.proxy; },
    };

    const result = await exec.run(runReq(dag, throwingJob, null));

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed" && result.value.error.kind === "node-crash") {
      expect(result.value.error.nodeId).toBe(EXECUTOR_NODE_ID);
      expect(typeof result.value.error.message).toBe("string");
    }
  });

  it("preserves the slice failure when checkpointFailure inspection also throws", async () => {
    const dag = singleNodeDag((async () => ok("unreachable")) as never);
    const reg = registered(dag);
    const exec = makeExecutor({
      sharedInfra: infraFailingWith(new Error("original context failure")),
      getRegisteredDag: () => reg,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const job = await seedJobLike(dag, null);
    const hostileJob: RunExecutionJob = {
      ...job,
      checkpointFailure: () => { throw new Error("checkpoint inspection failure"); },
    };

    const result = await exec.run(runReq(dag, hostileJob, null));

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed" && result.value.error.kind === "node-crash") {
      expect(result.value.error.retriability).toBe("non-retriable");
      expect(result.value.error.message).toContain("original context failure");
      expect(result.value.error.message).toContain("checkpoint inspection failure");
    }
  });

  it("a known dag that COMPLETES returns ok({ kind: 'completed' }) with the output", async () => {
    const dag = singleNodeDag((async () => ok("done")) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run(runReq(dag, jobLike, null));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.kind).toBe("completed");
      if (res.value.kind === "completed") expect(res.value.output).toBe("done");
    }
  });

  it("a checkpoint persistence failure fails closed instead of replaying the prior checkpoint", async () => {
    const dag = singleNodeDag((async () => ok("done")) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null, { failCheckpoint: true });

    const result = await exec.run(runReq(dag, jobLike, null));

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed") {
      expect(result.value.error).toMatchObject({
        kind: "node-crash",
        retriability: "non-retriable",
        nodeId: EXECUTOR_NODE_ID,
      });
      if (result.value.error.kind === "node-crash") {
        expect(result.value.error.message).toContain("stopped to avoid replaying side effects");
        expect(result.value.error.message).toContain("saveCheckpoint");
      }
    }
  });

  it("a genuine run-FAILURE is the `failed` outcome on the OK channel (service settles it)", async () => {
    // A node that throws a bare Error → the kernel wraps it; the executor maps the
    // thrown failure onto `ok({ kind: "failed" })`, NOT the `err` channel.
    const dag = singleNodeDag((async () => { throw new Error("boom in node"); }) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run(runReq(dag, jobLike, null));
    expect(res.ok).toBe(true); // host infra is fine — the RUN failed, not the host
    if (res.ok) {
      expect(res.value.kind).toBe("failed");
      if (res.value.kind === "failed") {
        expect(res.value.error).toBeDefined();
        expect(typeof res.value.error.kind).toBe("string");
      }
    }
  });

  it("toFrameworkError surfaces the kernel's FrameworkError cause verbatim (cause-unwrap branch)", async () => {
    // `runResumableDagJob` throws an Error whose `cause` is the real FrameworkError
    // (here a deterministic node throw → non-retriable node-crash). The executor's
    // `toFrameworkError` takes the `cause` branch and surfaces that framework error
    // verbatim — NOT the synthetic node-crash on EXECUTOR_NODE_ID it would emit
    // if the cause were missing.
    const dag = singleNodeDag((async () => { throw new Error("node blew up"); }) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run(runReq(dag, jobLike, null));
    expect(res.ok && res.value.kind).toBe("failed");
    if (res.ok && res.value.kind === "failed") {
      const e = res.value.error;
      // A genuine node-scoped framework error came through (cause unwrapped)…
      expect(e.kind).toBe("node-crash");
      if (e.kind === "node-crash") {
        expect(e.nodeId).toBe(nodeId("only"));
        expect(e.retriability).toBe("non-retriable");
        expect(e.message).toBe("node blew up");
      }
      // …rather than the host's fallback wrapper on the executor sentinel.
      expect(e.kind === "node-crash" && e.nodeId === EXECUTOR_NODE_ID).toBe(false);
    }
  });

  it("falls back to node-crash on EXECUTOR_NODE_ID when a thrown error carries NO framework cause", async () => {
    // The executor's `getRegisteredDag` is fine, but `createNodeContextForDag` is
    // exercised with a context-build throw (a non-FrameworkError, no `.cause`):
    // the slice-timeout setTimeout still arms, and the bare throw maps to the
    // host's fallback FrameworkError. We provoke it via a SharedInfra whose
    // capability read throws synchronously during context construction.
    const res = await runWithSetupFault(new Error("infra exploded"));
    expect(res.ok && res.value.kind).toBe("failed");
    if (res.ok && res.value.kind === "failed") {
      const e = res.value.error;
      expect(e.kind).toBe("node-crash");
      if (e.kind === "node-crash") expect(e.nodeId).toBe(EXECUTOR_NODE_ID);
    }
  });

  it("a hostile caught value cannot escape while diagnostics are rendered", async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const result = await runWithSetupFault(revoked.proxy);

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed" && result.value.error.kind === "node-crash") {
      expect(result.value.error.nodeId).toBe(EXECUTOR_NODE_ID);
      expect(typeof result.value.error.message).toBe("string");
    }
  });

  it("a context-build throw settles as `failed` carrying the wiring fault's message (the durable diagnostic)", async () => {
    // The setup phase is host wiring (context build), not an in-DAG node crash.
    // Whatever channel settles it, the recorded FrameworkError must carry the
    // factory's actual message — the operator's only durable diagnostic (the
    // service's err-channel mapping would drop it), and the log line must be
    // findable at error level with the message attached.
    const res = await runWithSetupFault(new Error("infra exploded"));
    expect(res.ok && res.value.kind).toBe("failed");
    if (res.ok && res.value.kind === "failed") {
      const e = res.value.error;
      if (e.kind !== "node-crash") {
        throw new Error(`expected the node-crash fallback, got ${e.kind}`);
      }
      // The factory's actual message survives into the recorded error.
      expect(e.message).toContain("infra exploded");
    }
  });

  it("logs whether a slice failed while it was set up or while its nodes ran", async () => {
    const messages: string[] = [];
    const logger = { ...silentLog, error: (message: string) => void messages.push(message) };
    await runWithSetupFault(new Error("infra exploded"), logger);

    const dag = singleNodeDag((async () => { throw new Error("node blew up"); }) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, logger });
    await exec.run(runReq(dag, await seedJobLike(dag, null), null));

    expect(messages).toEqual(["hitl: run slice setup failed", "hitl: run slice failed"]);
  });

  it("a throwing failure logger cannot replace the original failed outcome", async () => {
    const result = await runWithSetupFault(new Error("original setup failure"), {
      info: () => {},
      warn: () => {},
      error: () => { throw new Error("logger transport failed"); },
    });

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed" && result.value.error.kind === "node-crash") {
      expect(result.value.error.message).toContain("original setup failure");
    }
  });
});

// ── The park seam (LC-3, AD-13): only re-authorization-required parks ────────

const REAUTHORIZATION: ReauthorizationRequiredError = {
  kind: "authority-unavailable",
  scope: "dynamics:accounts.read",
  agentClientId: "fugue-agent-exec",
  cause: { kind: "reauthorization-required", reason: "custody-absent" },
};

/** A budget-refused map fan: the one cause a resume's re-authorization can never clear, so it must not park. */
const REFUSAL: FanRefusal = {
  axis: "calls",
  ceiling: { kind: "calls", limit: 10 },
  perChildEstimate: 2,
  estimatorApplied: "largest-seen",
  effectiveConcurrency: 2,
  completed: 3,
  remaining: 4,
  lowerBound: false,
  hint: "redeploy the DAG with a larger budget",
  scopePath: [],
};

/** An indexed re-authorization failure as a map fan's drain reports it. */
const indexedReauthorization = (index: number, error: ReauthorizationRequiredError = REAUTHORIZATION): IndexedError<ReauthorizationRequiredError> =>
  ({ index: mapIndex(index), error });

/** A fan summary built through the framework's one sanctioned constructor, so its ordering invariant holds. */
const fanSummary = (
  primary: IndexedError<FrameworkError>,
  causes: FanFailureCauses<FrameworkError>,
): FrameworkError => frameworkError.fanChildFailed(nodeId("fan"), primary, causes);

/** Failures that settle the run as they always did: application failures and every other authority cause. */
const NEVER_PARKED: readonly { readonly name: string; readonly error: FrameworkError }[] = [
  { name: "an application validation failure", error: { kind: "validation", nodeId: nodeId("only"), message: "bad draft" } },
  {
    name: "an app run's federation refusal (AS-007, AS-008)",
    error: { kind: "authority-unavailable", scope: "msgraph:mail.send", agentClientId: "fugue-agent-exec", cause: federationRejectedCause("audience") },
  },
  {
    name: "an unconfigured authority",
    error: { kind: "authority-unavailable", scope: "msgraph:mail.send", agentClientId: "fugue-agent-exec", cause: { kind: "authority-unconfigured", missing: ["ENTRA_TENANT_ID"] } },
  },
  {
    name: "a capability the run never admitted",
    error: { kind: "authority-unavailable", scope: "msgraph:mail.send", agentClientId: "fugue-agent-exec", cause: { kind: "capability-not-admitted" } },
  },
];

describe("createRunExecutor — the park seam: a node needing re-authorization parks the run", () => {
  it("isReauthorizationRequired holds for every re-authorization reason", () => {
    for (const reason of REAUTHORIZATION_REASONS) {
      expect(isReauthorizationRequired({ ...REAUTHORIZATION, cause: { kind: "reauthorization-required", reason } })).toBe(true);
    }
  });

  for (const { name, error } of NEVER_PARKED) {
    it(`AS-008: ${name} never parks`, () => {
      expect(isReauthorizationRequired(error)).toBe(false);
    });
  }

  it("toSettledOutcome maps a parked outcome to awaiting-reauthorization at its node, for its capability and reason", () => {
    expect(toSettledOutcome({ kind: "parked", nodeId: nodeId("only"), error: REAUTHORIZATION }, UNGATED)).toEqual({
      kind: "awaiting-reauthorization",
      nodeId: nodeId("only"),
      capability: "dynamics:accounts.read",
      reason: "custody-absent",
    });
  });

  it("#77: a fan summary whose every cause needs re-authorization parks, and one with any other cause never does", () => {
    const allReauthorization = fanSummary(indexedReauthorization(1), {
      kind: "secondaries",
      secondary: [indexedReauthorization(3)],
    });
    expect(isReauthorizationRequired(allReauthorization)).toBe(true);

    const notAllReauthorization: readonly {
      readonly name: string;
      readonly error: FrameworkError;
    }[] = [
      {
        name: "a secondary application failure",
        error: fanSummary(indexedReauthorization(1), {
          kind: "secondaries",
          secondary: [{ index: mapIndex(3), error: { kind: "validation", nodeId: nodeId("fan"), message: "bad row" } }],
        }),
      },
      {
        name: "a budget refusal alongside the failures",
        error: fanSummary(indexedReauthorization(1), {
          kind: "secondaries-and-refusal",
          secondary: [indexedReauthorization(3)],
          refusal: REFUSAL,
        }),
      },
      {
        name: "only a budget refusal",
        error: fanSummary(indexedReauthorization(1), { kind: "refusal", refusal: REFUSAL }),
      },
      {
        name: "a primary application failure",
        error: fanSummary(
          { index: mapIndex(1), error: { kind: "validation", nodeId: nodeId("fan"), message: "bad row" } },
          { kind: "secondaries", secondary: [indexedReauthorization(3)] },
        ),
      },
    ];
    for (const { name, error } of notAllReauthorization) {
      expect(isReauthorizationRequired(error), name).toBe(false);
    }
  });

  it("#77: toSettledOutcome reads a parked fan summary's capability, reason and claims from its primary", () => {
    const primary: ReauthorizationRequiredError = {
      ...REAUTHORIZATION,
      cause: { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS },
    };
    const summary = fanSummary(indexedReauthorization(1, primary), {
      kind: "secondaries",
      secondary: [indexedReauthorization(3)],
    });
    if (!isReauthorizationRequired(summary)) throw new Error("expected an all-reauthorization summary");

    expect(toSettledOutcome({ kind: "parked", nodeId: nodeId("fan"), error: summary }, UNGATED)).toEqual({
      kind: "awaiting-reauthorization",
      nodeId: nodeId("fan"),
      capability: "dynamics:accounts.read",
      reason: "refused",
      claims: CA_CLAIMS,
    });
  });

  it("#77: a map whose children need re-authorization parks at the map node, and the resume re-runs only the failed indices", async () => {
    let refuse = true;
    const runs: number[] = [];
    const child = defineDag({
      id: "child",
      nodes: {
        work: createFetchNode({
          id: "work", inputSchema: z.number(), outputSchema: z.number(),
          fetch: async (n) => {
            runs.push(n);
            return refuse && (n === 2 || n === 4) ? err(REAUTHORIZATION) : ok(n * 2);
          },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "work" }],
      outputNodeId: "work",
    });
    const fan = createMapNode({
      id: "fan", inputSchema: z.object({ items: z.array(z.number()) }), outputSchema: z.array(z.number()),
      widthFrom: "items", maxWidth: 8, child, childOutputSchema: z.number(), reduce: (values) => ok([...values]),
      childConcurrency: 4,
    });
    const dag = defineDag({ id: "exec-dag", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
    const reg = registered(dag);
    const exec = makeExecutor({
      sharedInfra: { ...sharedInfra(), redis: checkpointingRedis() },
      getRegisteredDag: () => reg,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const input = { items: [1, 2, 3, 4] };
    const job = await seedJobLike(dag, input);

    expect(await exec.run(runReq(dag, job, input))).toEqual(
      ok({ kind: "awaiting-reauthorization", nodeId: nodeId("fan"), capability: "dynamics:accounts.read", reason: "custody-absent" }),
    );
    expect(JSON.parse(job.persistedCheckpoint()).state.kind).toBe("parked");

    refuse = false;
    expect(await exec.run(runReq(dag, job, input))).toEqual(ok({ kind: "completed", output: [2, 4, 6, 8] }));
    // The first slice ran every index; the resume ran only the unacknowledged ones.
    expect([...runs].sort((a, b) => a - b)).toEqual([1, 2, 2, 3, 4, 4]);
  });

  it("ADR-0126: a resumed map gathers a finished child's Date and Set as the child returned them", async () => {
    let refuse = true;
    const runs: number[] = [];
    const childOutput = z.object({ at: z.date(), tags: z.set(z.string()) });
    const outputOf = (n: number) => ({ at: new Date(n), tags: new Set([`t${n}`]) });
    const child = defineDag({
      id: "child",
      nodes: {
        work: createFetchNode({
          id: "work", inputSchema: z.number(), outputSchema: childOutput,
          fetch: async (n) => {
            runs.push(n);
            return refuse && n === 2 ? err(REAUTHORIZATION) : ok(outputOf(n));
          },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "work" }],
      outputNodeId: "work",
    });
    const fan = createMapNode({
      id: "fan", inputSchema: z.object({ items: z.array(z.number()) }), outputSchema: z.array(childOutput),
      widthFrom: "items", maxWidth: 8, child, childOutputSchema: childOutput, reduce: (values) => ok([...values]),
      childConcurrency: 1,
    });
    const dag = defineDag({ id: "exec-dag", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: { ...sharedInfra(), redis: checkpointingRedis() }, getRegisteredDag: () => reg });
    const input = { items: [1, 2] };
    const job = await seedJobLike(dag, input);

    const parked = await exec.run(runReq(dag, job, input));
    expect(parked.ok && parked.value.kind).toBe("awaiting-reauthorization");
    refuse = false;
    expect(await exec.run(runReq(dag, job, input))).toEqual(ok({ kind: "completed", output: [outputOf(1), outputOf(2)] }));
    // The first child was read back from the store, not run again.
    expect(runs).toEqual([1, 2, 2]);
  });

  it("ADR-0111: a refused cause naming a claims challenge parks with that challenge; one naming none parks with no claims key", () => {
    const refused: ReauthorizationRequiredError = { ...REAUTHORIZATION, cause: { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS } };
    expect(toSettledOutcome({ kind: "parked", nodeId: nodeId("only"), error: refused }, UNGATED)).toEqual({
      kind: "awaiting-reauthorization",
      nodeId: nodeId("only"),
      capability: "dynamics:accounts.read",
      reason: "refused",
      claims: CA_CLAIMS,
    });
    const plain = toSettledOutcome({
      kind: "parked",
      nodeId: nodeId("only"),
      error: { ...REAUTHORIZATION, cause: { kind: "reauthorization-required", reason: "refused" } },
    }, UNGATED);
    expect(Object.keys(plain).sort()).toEqual(["capability", "kind", "nodeId", "reason"]);
  });

  it("ADR-0111: a custody reason never parks with a claims key", () => {
    for (const reason of CUSTODY_REAUTHORIZATION_REASONS) {
      const parked = toSettledOutcome({
        kind: "parked",
        nodeId: nodeId("only"),
        error: { ...REAUTHORIZATION, cause: { kind: "reauthorization-required", reason } },
      }, UNGATED);
      expect(Object.keys(parked)).not.toContain("claims");
    }
  });

  it("toSettledOutcome keeps completed and suspended as they were", () => {
    expect(toSettledOutcome({ kind: "completed", output: "x" }, UNGATED)).toEqual({ kind: "completed", output: "x" });
    const prompt = nonEmptyString("Approve?");
    expect(toSettledOutcome({ kind: "suspended", nodeId: nodeId("only"), prompt }, UNGATED)).toEqual({
      kind: "suspended",
      nodeId: nodeId("only"),
      prompt,
    });
  });

  it("ADR-0144: a deadline the DAG gives its review reaches the reviewer's notification and the parked run", async () => {
    const decideWithinMs = asReviewWindowMs(60_000)!;
    const dag = defineDag({
      id: "exec-dag",
      nodes: { only: makeNode("only", { run: async () => ok("x"), humanReview: { prompt: nonEmptyString("Approve?"), decideWithinMs } }) },
      edges: [{ from: DAG_INPUT, to: "only" }],
      outputNodeId: "only",
    });
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const asked: unknown[] = [];
    const parked = await exec.run({
      ...runReq(dag, await seedJobLike(dag, null), null),
      onHumanReview: async (review) => { asked.push(review.decideWithinMs); return { kind: "pending" }; },
    });
    expect(parked).toEqual(ok({ kind: "suspended", nodeId: nodeId("only"), prompt: nonEmptyString("Approve?"), decideWithinMs }));
    expect(asked).toEqual([decideWithinMs]);
  });

  it("ADR-0144: of several gates, each keeps its own deadline, and one without has none", () => {
    const [hour, day] = [asReviewWindowMs(3_600_000)!, asReviewWindowMs(86_400_000)!];
    const prompt = nonEmptyString("Approve?");
    const dag = defineDag({
      id: "exec-dag",
      nodes: {
        first: makeNode("first", { humanReview: { prompt, decideWithinMs: hour } }),
        second: makeNode("second", { humanReview: { prompt, decideWithinMs: day } }),
        open: makeNode("open", { humanReview: { prompt } }),
      },
      edges: [{ from: DAG_INPUT, to: "first" }, { from: "first", to: "second" }, { from: "second", to: "open" }],
      outputNodeId: "open",
    });
    const parkedAt = (id: string) => toSettledOutcome({ kind: "suspended", nodeId: nodeId(id), prompt }, dag);
    expect(parkedAt("first")).toEqual({ kind: "suspended", nodeId: nodeId("first"), prompt, decideWithinMs: hour });
    expect(parkedAt("second")).toEqual({ kind: "suspended", nodeId: nodeId("second"), prompt, decideWithinMs: day });
    expect(Object.keys(parkedAt("open"))).not.toContain("decideWithinMs");
  });

  it("a node needing re-authorization parks the slice: awaiting-reauthorization, the checkpoint parked at that node", async () => {
    const dag = singleNodeDag((async () => err(REAUTHORIZATION)) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);

    const res = await exec.run(runReq(dag, jobLike, null));

    expect(res).toEqual(ok({ kind: "awaiting-reauthorization", nodeId: nodeId("only"), capability: "dynamics:accounts.read", reason: "custody-absent" }));
    expect(JSON.parse(jobLike.persistedCheckpoint()).state.kind).toBe("parked");
  });

  it("ADR-0111: a node refused under a Conditional Access challenge parks the slice naming that challenge", async () => {
    const refused: ReauthorizationRequiredError = { ...REAUTHORIZATION, cause: { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS } };
    const dag = singleNodeDag((async () => err(refused)) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);

    const res = await exec.run(runReq(dag, jobLike, null));

    expect(res).toEqual(
      ok({ kind: "awaiting-reauthorization", nodeId: nodeId("only"), capability: "dynamics:accounts.read", reason: "refused", claims: CA_CLAIMS }),
    );
    expect(JSON.parse(jobLike.persistedCheckpoint()).state.kind).toBe("parked");
  });

  for (const { name, error } of NEVER_PARKED) {
    it(`AS-007: a slice whose node fails with ${name} settles failed, never parked`, async () => {
      const dag = singleNodeDag((async () => err(error)) as never);
      const reg = registered(dag);
      const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
      const jobLike = await seedJobLike(dag, null);

      const res = await exec.run(runReq(dag, jobLike, null));

      expect(res.ok && res.value.kind).toBe("failed");
      expect(JSON.parse(jobLike.persistedCheckpoint()).state.kind).not.toBe("parked");
    });
  }
});

describe("createRunExecutor — a slice mints as its recorded authority, never from the agent-client map", () => {
  /** A one-node DAG requiring `requires`, counting its executions. */
  const countingDag = (requires: readonly string[]) => {
    let executions = 0;
    const dag = singleNodeDag((async () => {
      executions += 1;
      return ok("ran");
    }) as never);
    const node = dag.nodes[0];
    if (node === undefined) throw new Error("single node expected");
    const withRequires: DagDef = { ...dag, nodes: [{ ...node, requires: requires as readonly Capability[] }] } as DagDef;
    return { dag: withRequires, executions: () => executions };
  };

  it("a brokered agent run mints through its slice's one handle as its recorded agent, whatever the agent-client map says", async () => {
    const minted: unknown[] = [];
    const broker: CapabilityBroker = {
      mintFor: async (inv) => {
        minted.push(inv.origin);
        return ok({});
      },
      provides: (c) => (c as string).includes(":"),
    };
    // A capability-free node still dispatches through the handle: one mint per node.
    const { dag, executions } = countingDag([]);
    const reg = registered(dag);
    const owner = ownerOver(brokeredOver(ADMITTED_CATALOG), broker);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: {}, runAuthority: owner.lifecycle });

    const res = await exec.run({ ...runReq(dag, await seedJobLike(dag, null), null), authority: boundOf(agentAuthority([])) });

    expect(res).toEqual(ok({ kind: "completed", output: "ran" }));
    expect(executions()).toBe(1);
    expect(owner.forRuns.map(({ runId }) => String(runId))).toEqual(["run-1"]);
    expect(minted).toEqual([{ kind: "agent", agentClientId: EXEC_AGENT }]);
  });

  it("zero-regression: an unbrokered run of an unmapped DAG COMPLETES and builds no handle", async () => {
    const dag = singleNodeDag((async () => ok("would-succeed")) as never);
    const reg = registered(dag);
    const owner = ownerOver({ kind: "unbrokered" });
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: {}, runAuthority: owner.lifecycle });
    const res = await exec.run(runReq(dag, await seedJobLike(dag, null), null));
    expect(res.ok && res.value.kind).toBe("completed");
    expect(owner.forRuns).toEqual([]);
  });

  const drifts: readonly {
    readonly name: string;
    readonly recorded: RunAuthority;
    readonly now: BrokeringNow;
    readonly agentClientMap: Record<string, string>;
    readonly agent: string;
    readonly changes: readonly AuthorityChangedCapability[];
    /** The operator's log line for each change: what moved, from what to what (never a credential). */
    readonly logged: readonly string[];
  }[] = [
    {
      name: "an app capability the boot catalog now classifies delegated (mode-changed)",
      recorded: agentAuthority([USERS_READ]),
      now: brokeredOver(catalogOf({ [USERS_READ]: { authority: "delegated", resource: "graph", permissions: ["User.Read"] } })),
      agentClientMap: {},
      agent: EXEC_AGENT,
      changes: [{ capability: USERS_READ, change: "mode-changed" }],
      logged: [`${USERS_READ} (mode-changed)`],
    },
    {
      name: "an admitted capability the boot catalog no longer lists (removed)",
      recorded: agentAuthority([USERS_READ]),
      now: brokeredOver(catalogOf({})),
      agentClientMap: {},
      agent: EXEC_AGENT,
      changes: [{ capability: USERS_READ, change: "removed" }],
      logged: [`${USERS_READ} (removed)`],
    },
    {
      // IN-22: the domain's change carries the admitted and current resource;
      // the run's failure names only the capability and the change, the shape
      // a persisted authority-unavailable cause re-establishes on recovery.
      name: "an app capability whose resource the boot catalog changed (resource-changed), its failure naming no resource",
      recorded: agentAuthority([USERS_READ]),
      now: brokeredOver(catalogOf({ [USERS_READ]: { authority: "app", resource: "dynamics" } })),
      agentClientMap: {},
      agent: EXEC_AGENT,
      changes: [{ capability: USERS_READ, change: "resource-changed" }],
      logged: [`${USERS_READ} (resource-changed: graph -> dynamics)`],
    },
    {
      // ADR-0106: a delegated capability's permissions changed since admission.
      // The failure names only the capability and the change; the log line
      // names the admitted and current permissions, which carry no credential.
      name: "a delegated capability whose permissions the boot catalog changed (permissions-changed), its failure naming no permission",
      recorded: DELEGATED_USERS_READ,
      now: brokeredOver(catalogOf({ [USERS_READ]: { authority: "delegated", resource: "graph", permissions: ["User.Read.All", "User.Read"] } })),
      agentClientMap: {},
      agent: EXEC_AGENT,
      changes: [{ capability: USERS_READ, change: "permissions-changed" }],
      logged: [`${USERS_READ} (permissions-changed: User.Read -> User.Read User.Read.All)`],
    },
    {
      name: "an unbrokered record resumed on a host that now brokers its capability (newly-brokered), named by the DAG's mapped agent",
      recorded: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([{ nodeId: nodeId("only"), capability: USERS_READ }]) },
      now: brokeredOver(ADMITTED_CATALOG),
      agentClientMap: { "exec-dag": "fugue-agent-mapped" },
      agent: "fugue-agent-mapped",
      changes: [{ capability: USERS_READ, change: "newly-brokered" }],
      logged: [`${USERS_READ} (newly-brokered)`],
    },
    {
      name: "the same newly-brokered drift for an unmapped DAG, naming the explicit unmapped marker, never a blank agent",
      recorded: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([{ nodeId: nodeId("only"), capability: USERS_READ }]) },
      now: brokeredOver(ADMITTED_CATALOG),
      agentClientMap: {},
      agent: UNMAPPED_AGENT_CLIENT,
      changes: [{ capability: USERS_READ, change: "newly-brokered" }],
      logged: [`${USERS_READ} (newly-brokered)`],
    },
  ];
  for (const drift of drifts) {
    it(`AS-042: ${drift.name} settles the slice failed authority-changed before any node runs or any handle is built`, async () => {
      const { dag, executions } = countingDag([USERS_READ]);
      const reg = registered(dag);
      const owner = ownerOver(drift.now);
      const errors: { readonly msg: string; readonly data: unknown }[] = [];
      const exec = makeExecutor({
        sharedInfra: sharedInfra(),
        getRegisteredDag: () => reg,
        agentClientMap: drift.agentClientMap,
        runAuthority: owner.lifecycle,
        logger: { ...silentLog, error: (msg, data) => void errors.push({ msg, data }) },
      });
      const job = await seedJobLike(dag, null);
      const before = job.persistedCheckpoint();

      const res = await exec.run({ ...runReq(dag, job, null), authority: boundOf(drift.recorded) });

      const [first, ...rest] = drift.changes;
      if (first === undefined) throw new Error("a drift row names a change");
      expect(res).toEqual(ok({ kind: "failed", error: authorityChangedError(drift.agent, [first, ...rest]) }));
      expect(executions()).toBe(0);
      expect(owner.forRuns).toEqual([]);
      expect(job.persistedCheckpoint()).toBe(before);
      expect(errors).toEqual([{
        msg: "hitl: run authority changed since admission — failing the run before any node",
        data: { runId: "run-1", dagId: "exec-dag", changes: drift.logged },
      }]);
    });
  }
});

describe("createRunExecutor — broker LLM metering survives HITL resume", () => {
  it("hydrates the first slice's broker call and refuses provider egress after approval", async () => {
    let providerCalls = 0;
    const brokerLlm: LlmClient = {
      sendStructured: async <O>() => {
        providerCalls += 1;
        return ok({ output: "ok" as O, rawText: "", ...tokensOnly(1, 0) });
      },
      sendWithTools: async <O>() => {
        providerCalls += 1;
        return ok({ output: "ok" as O, rawText: "", ...tokensOnly(1, 0) });
      },
    };
    const capability = "resumeBrokerLlm" as Capability;
    const broker: CapabilityBroker = {
      mintFor: async () => ok({
        [capability]: {
          clientKind: "llm",
          client: brokerLlm,
          pricingModel: { kind: "fixed", model: "gpt-4o" },
          runScopedOperations: {},
        },
      } as never),
      provides: (candidate) => candidate === capability,
    };
    const callBroker = (async (_input: unknown, ctx: NodeContext) => {
      const client = (ctx as unknown as Record<string, LlmClient>)[capability];
      if (client === undefined) throw new Error("broker LLM was not merged");
      const result = await client.sendStructured({
        system: "s",
        user: "u",
        model: "gpt-4o",
        schema: z.string(),
        nodeId: nodeId("broker-call"),
      });
      return result.ok ? ok(result.value.output) : result;
    }) as never;
    const dag = defineDag({
      id: "exec-dag",
      nodes: {
        beforeReview: makeNode("beforeReview", {
          run: callBroker,
          requires: [capability],
          humanReview: { prompt: "Approve?" } as never,
        }),
        afterReview: makeNode("afterReview", {
          run: callBroker,
          requires: [capability],
        }),
      },
      edges: [
        { from: DAG_INPUT, to: "beforeReview" },
        { from: "beforeReview", to: "afterReview" },
      ],
      outputNodeId: "afterReview",
    });
    const baseRegistration = registered(dag);
    const reg: RegisteredDag = {
      ...baseRegistration,
      config: { ...baseRegistration.config, llmBudget: { calls: 1 } },
    };
    const exec = makeExecutor({
      sharedInfra: sharedInfra(),
      getRegisteredDag: () => reg,
      runAuthority: ownerOver(brokeredOver(catalogOf({})), broker).lifecycle,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const job = await seedJobLike(dag, null);
    const authority = boundOf(agentAuthority([]));

    const parked = await exec.run({
      ...runReq(dag, job, null),
      authority,
      onHumanReview: async () => ({ kind: "pending" }),
    });
    expect(parked.ok && parked.value.kind).toBe("suspended");
    expect(providerCalls).toBe(1);

    const resumed = await exec.run({
      ...runReq(dag, job, null),
      authority,
      onHumanReview: approveThrough(job),
    });
    expect(resumed.ok && resumed.value.kind).toBe("failed");
    if (resumed.ok && resumed.value.kind === "failed") {
      expect(resumed.value.error.kind).toBe("llm-budget-exceeded");
    }
    expect(providerCalls).toBe(1);
  });
});

describe("createRunExecutor — what a slice stores (ADR-0126)", () => {
  const RETENTION_SEC = 604_800;

  /** A run over a Redis that can hold its spend, recording renewals and checkpoint saves in order. */
  const runRecording = async (retained: ReturnType<NonNullable<RedisPort["retainSpend"]>>, llmBudget?: { readonly calls: number }) => {
    const order: string[] = [];
    const redis = createMemoryRedis();
    const port: RedisPort = {
      ...redis.port,
      hGetAll: async () => ok({}),
      appendSpend: async () => ok(undefined),
      retainSpend: async ({ key, ttlSec }) => {
        order.push(`retain ${key} ${ttlSec}`);
        return retained;
      },
    };
    const dag = singleNodeDag((async () => ok({ customer: "private" })) as never);
    const base = registered(dag);
    const reg: RegisteredDag = llmBudget === undefined ? base : { ...base, config: { ...base.config, llmBudget } };
    const exec = makeExecutor({
      sharedInfra: { ...sharedInfra(), redis: port },
      getRegisteredDag: () => reg,
      runRetentionTtlSec: RETENTION_SEC,
    });
    const job = await seedJobLike(dag, null);
    const recorded: RunExecutionJob = {
      ...job,
      startSlice: async (timeoutMs) => {
        const started = await job.startSlice(timeoutMs);
        if (!started.ok) return started;
        const { value: slice } = started;
        return ok({
          get data() { return slice.data; },
          updateData: async (data) => { order.push("save"); await slice.updateData(data); },
          updateProgress: (progress) => slice.updateProgress(progress),
          appendEvent: (event, dedupKey) => slice.appendEvent(event, dedupKey),
        });
      },
    };
    const outcome = await exec.run(runReq(dag, recorded, null));
    return { outcome, order, keys: redis.keys() };
  };

  it("renews the run's spend for its retention before every checkpoint save, without any LLM call", async () => {
    const { outcome, order } = await runRecording(Promise.resolve(ok(undefined)));
    expect(outcome.ok && outcome.value.kind).toBe("completed");
    const saves = order.filter((step) => step === "save").length;
    expect(saves).toBeGreaterThan(0);
    expect(order).toEqual(Array.from({ length: saves }, () => [`retain fugue:eng:exec-dag:run-1:$spend ${RETENTION_SEC}`, "save"]).flat());
  });

  it("stores no node output of its own in Redis", async () => {
    const { keys } = await runRecording(Promise.resolve(ok(undefined)));
    expect(keys).toEqual([]);
  });

  it("fails a budgeted run whose spend cannot be renewed, before that checkpoint is saved", async () => {
    const { outcome, order } = await runRecording(Promise.resolve(err({ kind: "redis-unavailable", operation: "EXPIRE" })), { calls: 1 });
    expect(outcome).toMatchObject({ ok: true, value: { kind: "failed", error: {
      kind: "node-crash",
      retriability: "non-retriable",
      message: expect.stringContaining("checkpoint persistence failed"),
    } } });
    expect(order).not.toContain("save");
  });

  it("completes an unbudgeted run whose spend cannot be renewed", async () => {
    const { outcome } = await runRecording(Promise.resolve(err({ kind: "redis-unavailable", operation: "EXPIRE" })));
    expect(outcome.ok && outcome.value.kind).toBe("completed");
  });
});

describe("createRunExecutor — slice timeout (AbortController wiring)", () => {
  /** Long enough for a cold process to compile the DAG and enter the node the deadline must interrupt. */
  const SLICE_BUDGET_MS = 100;

  it("aborts a slice that outruns config.timeout and maps the abort to `failed`", async () => {
    // The node hangs until the injected signal fires — proving the slice is bounded
    // by `registered.config.timeout`, NOT by the (unbounded) human wait. A short
    // timeout makes the abort the reason the slice settles.
    const dag = singleNodeDag((async (_i: unknown, ctx: NodeContext) => {
      await new Promise<void>((_resolve, reject) => {
        if (!ctx.signal) return reject(new Error("no signal wired into ctx"));
        ctx.signal.addEventListener("abort", () => {
          const e = new Error("aborted") as Error & { name: string };
          e.name = "AbortError";
          reject(e);
        });
      });
      return ok(undefined as unknown);
    }) as never);
    const reg = registered(dag, SLICE_BUDGET_MS);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);

    const res = await exec.run(runReq(dag, jobLike, null));
    // Never throws: the abort surfaces as a settled `failed` outcome.
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.kind).toBe("failed");
  });

  it("hard-bounds an abort-insensitive node and fences late durable progress", async () => {
    const dag = singleNodeDag((async () => {
      await Bun.sleep(2 * SLICE_BUDGET_MS); // deliberately ignores ctx.signal
      return ok("late-success");
    }) as never);
    const reg = registered(dag, SLICE_BUDGET_MS);
    const exec = makeExecutor({
      sharedInfra: sharedInfra(),
      getRegisteredDag: () => reg,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const job = await seedJobLike(dag, null);

    const result = await Promise.race([
      exec.run(runReq(dag, job, null)),
      Bun.sleep(10 * SLICE_BUDGET_MS).then(() => { throw new Error("worker slice remained wedged"); }),
    ]);

    expect(result.ok && result.value.kind).toBe("failed");
    if (result.ok && result.value.kind === "failed") {
      expect(result.value.error.kind).toBe("aborted");
    }
    const checkpointAtTimeout = job.persistedCheckpoint();
    await Bun.sleep(2 * SLICE_BUDGET_MS); // past the late node's own completion
    expect(job.persistedCheckpoint()).toBe(checkpointAtTimeout);
  });

  it("rejects a checkpoint write that started before but reaches commit after the deadline", async () => {
    const dag = singleNodeDag((async () => ok("done")) as never);
    const reg = registered(dag, SLICE_BUDGET_MS);
    let markWriteStarted!: () => void;
    let releaseWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    const writeBlocked = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const job = await seedJobLike(dag, null, {
      beforeCheckpointCommit: async () => {
        markWriteStarted();
        await writeBlocked;
      },
    });
    const exec = makeExecutor({
      sharedInfra: sharedInfra(),
      getRegisteredDag: () => reg,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });
    const checkpointBefore = job.persistedCheckpoint();

    const execution = exec.run(runReq(dag, job, null));
    await writeStarted;
    const result = await execution;
    expect(result.ok && result.value.kind).toBe("failed");

    releaseWrite();
    await Bun.sleep(20);
    expect(job.persistedCheckpoint()).toBe(checkpointBefore);
  });

  it("does not consume a decision when its post-gate checkpoint reaches commit after timeout", async () => {
    const dag = defineDag({
      id: "exec-dag",
      nodes: {
        only: makeNode("only", {
          humanReview: { prompt: "Approve?" } as never,
          run: (async () => ok("reviewed")) as never,
        }),
      },
      edges: [{ from: DAG_INPUT, to: "only" }],
      outputNodeId: "only",
    });
    let blockCheckpoint = false;
    let markWriteStarted!: () => void;
    let releaseWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    const writeBlocked = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const job = await seedJobLike(dag, null, {
      beforeCheckpointCommit: async () => {
        if (!blockCheckpoint) return;
        markWriteStarted();
        await writeBlocked;
      },
    });
    let live = registered(dag, 60_000);
    const exec = makeExecutor({
      sharedInfra: sharedInfra(),
      getRegisteredDag: () => live,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
    });

    const parked = await exec.run({
      ...runReq(dag, job, null),
      onHumanReview: async () => ({ kind: "pending" }),
    });
    expect(parked.ok && parked.value.kind).toBe("suspended");

    live = registered(dag, SLICE_BUDGET_MS);
    blockCheckpoint = true;
    let consumed = 0;
    const resumed = exec.run({
      ...runReq(dag, job, null),
      onHumanReview: approveThrough(job),
      onDecisionConsumed: async () => { consumed += 1; },
    });
    await writeStarted;
    const timedOut = await resumed;
    expect(timedOut.ok && timedOut.value.kind).toBe("failed");

    releaseWrite();
    await Bun.sleep(20);
    expect(consumed).toBe(0);
  });

  it("aborts the node context immediately when the queue lease signal aborts", async () => {
    let observedAbort = false;
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const dag = singleNodeDag((async (_i: unknown, ctx: NodeContext) => {
      markStarted();
      await new Promise<void>((resolve) => {
        ctx.signal?.addEventListener("abort", () => {
          observedAbort = true;
          resolve();
        }, { once: true });
      });
      throw new Error("lease aborted");
    }) as never);
    const reg = registered(dag, 60_000);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const leaseController = new AbortController();
    const execution = exec.run({ ...runReq(dag, jobLike, null), signal: leaseController.signal });

    await started;
    leaseController.abort("ownership-lost");
    const result = await execution;

    expect(observedAbort).toBe(true);
    expect(result.ok && result.value.kind).toBe("failed");
  });

  it("aborts the running step's signal when config.timeout is up", async () => {
    const stopped = Promise.withResolvers<void>();
    const dag = singleNodeDag((async (_i: unknown, ctx: NodeContext) => {
      ctx.signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
      await stopped.promise;
      return ok("late");
    }) as never);
    const reg = registered(dag, SLICE_BUDGET_MS);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg });

    const result = await exec.run(runReq(dag, await seedJobLike(dag, null), null));

    expect(result.ok && result.value.kind).toBe("failed");
    await stopped.promise;
  });

  describe("a handover (ADR-0134)", () => {
    const twoStepDag = (first: TestNodeDef["run"], second: TestNodeDef["run"]): DagDef =>
      defineDag({
        id: "exec-dag",
        nodes: { first: makeNode("first", { run: first }), second: makeNode("second", { run: second }) },
        edges: [{ from: DAG_INPUT, to: "first" }, { from: "first", to: "second" }],
        outputNodeId: "second",
      });

    /** Run `dag`'s slice under a handover signal its steps abort themselves. */
    const runUnderHandover = async (
      dag: DagDef,
      handover: AbortController,
      opts: { readonly timeout?: number; readonly failCheckpoint?: boolean } = {},
    ) => {
      const { logger, logs } = collectLogs();
      const reg = registered(dag, opts.timeout ?? 60_000);
      const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, logger });
      const job = await seedJobLike(dag, null, opts);
      const result = await exec.run({ ...runReq(dag, job, null), handover: handover.signal });
      return { result, logs, checkpoint: job.persistedCheckpoint() };
    };

    it("stops a step that follows its signal, and settles nothing", async () => {
      const handover = new AbortController();
      const { result, logs } = await runUnderHandover(singleNodeDag((async (_i: unknown, ctx: NodeContext) => {
        handover.abort();
        ctx.signal?.throwIfAborted();
        return ok("not reached");
      }) as never), handover);

      expect(result).toEqual(ok({ kind: "handed-over" }));
      expect(logs.map(({ level, msg }) => ({ level, msg }))).toEqual([{ level: "info", msg: "hitl: run slice stopped for a handover" }]);
    });

    it("saves a step that ignored its signal, and does not start the next one", async () => {
      const handover = new AbortController();
      let secondRan = false;
      const { result, checkpoint } = await runUnderHandover(twoStepDag(
        (async () => { handover.abort(); return ok("first-output"); }) as never,
        (async () => { secondRan = true; return ok("second-output"); }) as never,
      ), handover);

      expect(result).toEqual(ok({ kind: "handed-over" }));
      expect(secondRan).toBe(false);
      expect(checkpoint).toContain("first-output");
    });

    it("completes the run when the last step finishes all the same", async () => {
      const handover = new AbortController();
      const { result } = await runUnderHandover(singleNodeDag((async () => { handover.abort(); return ok("done"); }) as never), handover);
      expect(result).toEqual(ok({ kind: "completed", output: "done" }));
    });

    it("starts no step when the handover came first", async () => {
      const handover = new AbortController();
      handover.abort();
      let ran = false;
      const { result } = await runUnderHandover(singleNodeDag((async () => { ran = true; return ok("x"); }) as never), handover);
      expect(result).toEqual(ok({ kind: "handed-over" }));
      expect(ran).toBe(false);
    });

    it("still fails a run whose checkpoint could not be written: the next host would repeat the step", async () => {
      const handover = new AbortController();
      const { result } = await runUnderHandover(
        singleNodeDag((async () => { handover.abort(); return ok("done"); }) as never), handover, { failCheckpoint: true },
      );
      expect(result.ok && result.value.kind).toBe("failed");
    });

    it("still fails a run whose used decision could not be cleared: the next host would apply it to a new review", async () => {
      const handover = new AbortController();
      const dag = defineDag({
        id: "exec-dag",
        nodes: { only: withHumanReview(makeNode("only", { run: (async () => ok("draft")) as never }), { prompt: "Good?" }) },
        edges: [{ from: DAG_INPUT, to: "only" }],
        outputNodeId: "only",
      });
      const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => registered(dag) });
      const job = await seedJobLike(dag, null);

      const result = await exec.run({
        ...runReq(dag, job, null),
        handover: handover.signal,
        onHumanReview: approveThrough(job),
        onDecisionConsumed: async () => {
          handover.abort();
          throw new Error("consumed decision cleanup failed");
        },
      });

      expect(result.ok && result.value.kind).toBe("failed");
    });

    it("still fails a run whose step outlasts config.timeout, so no other host starts it beside that step", async () => {
      const handover = new AbortController();
      const { result } = await runUnderHandover(singleNodeDag((async () => {
        handover.abort();
        await Bun.sleep(2 * SLICE_BUDGET_MS);
        return ok("late");
      }) as never), handover, { timeout: SLICE_BUDGET_MS });
      expect(result.ok && result.value.kind === "failed" && result.value.error.kind).toBe("aborted");
    });
  });

  it("a fast slice under config.timeout completes normally (timeout does not fire)", async () => {
    const dag = singleNodeDag((async () => ok("fast")) as never);
    const reg = registered(dag, 60_000);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run(runReq(dag, jobLike, null));
    expect(res.ok && res.value.kind).toBe("completed");
  });
});

// ── Operator fan cap through the executor (FR-030, AD-8) ─────────────────────
//
// fan-cap-wiring.test.ts pins that `sliceRunOptions` forwards the cap it is
// handed; THIS proves the cap given to `createRunExecutor` is the one a running
// fan obeys. The cap here (2) differs from both the authored concurrency (6)
// and the framework's fallback (8), so an executor that dropped its dependency
// would run the fan 6-wide and fail the assertion.

/** The shared in-memory RedisPort plus the two hash primitives a map node's checkpointer needs, which it does not carry. */
const checkpointingRedis = (): RedisPort => {
  const hashes = new Map<string, Map<string, string>>();
  return {
    ...createMemoryRedis().port,
    async hGetAll(k) { return ok(Object.fromEntries(hashes.get(k) ?? [])); },
    async hSet(k, field, value) {
      hashes.set(k, new Map(hashes.get(k)).set(field, value));
      return ok(undefined);
    },
  };
};

/**
 * A fan authored at `childConcurrency` 6 whose children hold for a timer tick,
 * so every child the scheduler admits is in flight together and
 * `maxInFlight` is exactly the fan's effective concurrency.
 */
const occupancyFanDag = () => {
  let inFlight = 0;
  const stats = { maxInFlight: 0 };
  const items = z.object({ items: z.array(z.number()) });
  const child = defineDag({
    id: "occupancy-child",
    nodes: { hold: createFetchNode({
      id: "hold", inputSchema: z.number(), outputSchema: z.number(),
      fetch: async (n) => {
        inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
        await Bun.sleep(5);
        inFlight -= 1;
        return ok(n * 2);
      },
    }) },
    edges: [{ from: DAG_INPUT, to: "hold" }],
    outputNodeId: "hold",
  });
  const fan = createMapNode({
    id: "fan", inputSchema: items, outputSchema: z.array(z.number()), widthFrom: "items", maxWidth: 32,
    child, childOutputSchema: z.number(), reduce: (xs) => ok([...xs]), childConcurrency: 6,
  });
  const dag = defineDag({ id: "exec-dag", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
  return { dag, stats };
};

describe("createRunExecutor — the operator fan cap bounds a running fan (FR-030)", () => {
  const input = { items: [0, 1, 2, 3, 4, 5, 6, 7, 8] };
  const doubled = input.items.map((n) => n * 2);
  const runFan = async (exec: ReturnType<typeof createRunExecutor>, dag: DagDef) =>
    exec.run(runReq(dag, await seedJobLike(dag, input), input));

  it("clamps an authored childConcurrency above a non-default operator cap to that cap", async () => {
    const { dag, stats } = occupancyFanDag();
    const reg = registered(dag);
    const exec = createRunExecutor({
      fanConcurrencyCap: fanConcurrencyCap(2),
      runAuthority: UNBROKERED_OWNER,
      sharedInfra: { ...sharedInfra(), redis: checkpointingRedis() },
      getRegisteredDag: () => reg,
    });

    const res = await runFan(exec, dag);

    expect(res).toEqual(ok({ kind: "completed", output: doubled }));
    expect(stats.maxInFlight).toBe(2);
  });

  it("control: the same fan under the default cap runs at its authored 6 (the cap above is what bounded it)", async () => {
    const { dag, stats } = occupancyFanDag();
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: { ...sharedInfra(), redis: checkpointingRedis() }, getRegisteredDag: () => reg });

    const res = await runFan(exec, dag);

    expect(res).toEqual(ok({ kind: "completed", output: doubled }));
    expect(stats.maxInFlight).toBe(6);
  });
});

// ── Routed-tenant forwarding on the HITL resume path (ADR-0067 / SC-001) ──────
//
// The factory's routedTenant→namespace precedence is proven in
// node-context-factory.test.ts; THESE tests prove the executor actually FORWARDS
// its `deps.tenant` into the factory's `routedTenant` (a regression dropping it
// would silently namespace a resumed run's cache/checkpoint keys under the
// dag.team fallback — an SC-001 escape when the tenant id != the DAG's team).

import { tenantId } from "../../../domain/tenant.js";

const mkTenant = (s: string) => {
  const r = tenantId(s);
  if (!r.ok) throw new Error(`bad test tenant: ${s}`);
  return r.value;
};

/** A single-node DAG that writes one cache key, over an inspectable in-memory Redis. */
const cacheProbe = () => {
  const redis = createMemoryRedis();
  const infra: SharedInfra = { ...sharedInfra(), redis: redis.port };
  const dag = singleNodeDag((async (_i: unknown, ctx: NodeContext) => {
    if (!ctx.cache) throw new Error("expected a namespaced cache on the node context");
    await ctx.cache.set("probe", { v: 1 });
    return ok("done");
  }) as never);
  return { redis, infra, dag, reg: registered(dag) };
};

describe("createRunExecutor — forwards deps.tenant as routedTenant (SC-001)", () => {
  it("namespaces a resumed run's keys under deps.tenant, NEVER the DAG's owning team (id != team)", async () => {
    // The DAG is owned by team "eng" (see `registered`); the worker is routed for
    // tenant "acme-prod". A node writes a cache key during the run — it must land
    // under fugue:acme-prod:, proving deps.tenant flowed into the node context.
    const { redis, infra, dag, reg } = cacheProbe();
    const exec = makeExecutor({
      sharedInfra: infra,
      getRegisteredDag: () => reg,
      agentClientMap: { "exec-dag": "fugue-agent-exec" },
      tenant: mkTenant("acme-prod"),
    });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run(runReq(dag, jobLike, null));
    expect(res.ok && res.value.kind).toBe("completed");

    const keys = redis.keys();
    const namespaced = keys.filter((k) => k.startsWith("fugue:"));
    expect(namespaced.length).toBeGreaterThan(0); // non-vacuous: the node DID write
    expect(namespaced.every((k) => k.startsWith("fugue:acme-prod:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("fugue:eng:"))).toBe(false);
  });

  it("OMITTING deps.tenant falls back to the dag.team derivation (single-tenant parity)", async () => {
    const { redis, infra, dag, reg } = cacheProbe();
    // No `tenant` → the factory derives the namespace from dag.team ("eng").
    const exec = makeExecutor({ sharedInfra: infra, getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run(runReq(dag, jobLike, null));
    expect(res.ok && res.value.kind).toBe("completed");
    expect(redis.keys().some((k) => k.startsWith("fugue:eng:"))).toBe(true);
  });
});

describe("createRunExecutor — a user run resumes on its recorded attribution alone (FR-004)", () => {
  it("a user's run resumes and completes from its recorded authority (realm subject and Entra principal), with no user credential re-presented", async () => {
    // The recorded authority names the initiator only: no bearer token is
    // retained for the run, so none is re-presented on resume either. A
    // regression that started requiring a user credential to resume would
    // break this user-path completion.
    const user: RunAuthority = {
      kind: "unbrokered",
      principal: {
        kind: "user",
        initiator: {
          realmSub: "user-123" as RealmSubject,
          entra: {
            oid: "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f" as EntraObjectId,
            tid: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9" as EntraTenantId,
          },
        },
      },
      access: unbrokeredAccessOf([]),
    };
    const dag = singleNodeDag((async () => ok("done")) as never);
    const reg = registered(dag);
    const exec = makeExecutor({ sharedInfra: sharedInfra(), getRegisteredDag: () => reg, agentClientMap: { "exec-dag": "fugue-agent-exec" } });
    const jobLike = await seedJobLike(dag, null);
    const res = await exec.run({ ...runReq(dag, jobLike, null), authority: boundOf(user) });
    expect(res.ok && res.value.kind).toBe("completed");
  });
});
