// run-store-job.test.ts — the run-store-backed JobLike (ADR-0060).
//
// The kernel checkpoints {state, context, transitions} after every transition
// through this handle. Two load-bearing invariants are pinned here:
//   1. A PERSIST FAILURE is fatal — updateData() throws so the kernel aborts and
//      the host terminalizes the run rather than replaying side effects from the
//      last good checkpoint or silently advancing unpersisted state.
//   2. Parse-don't-validate at deserialization — a corrupt checkpoint (malformed
//      JSON or an invalid envelope shape) is REJECTED as a Result error rather
//      than `as`-cast into a bad `DagPhase` that would later blow up the
//      exhaustive transition with a NonExhaustiveError.

import { describe, it, expect } from "bun:test";
import {
  ok,
  err,
  toJson,
  fromJson,
  freshnessExecutionEpoch,
  nonEmptyString,
  parseTransitionOrdinal,
  GENESIS_TRANSITIONS,
} from "@fuguejs/framework";
import type {
  RunId,
  NodeId,
  DagPhase,
  DagMachineContextPersisted,
  KernelCheckpoint,
  Result,
  TransitionOrdinal,
} from "@fuguejs/framework";
import { createRunExecutionFenceAuthority, createRunLeaseAuthority } from "../ports.js";
import type { RunExecutionJob, RunStorePort } from "../ports.js";
import { parseTeamsActivityId } from "../types.js";
import type { ApprovalChannel, ApprovalRecord, CheckpointEnvelope, DecidedAction, HitlDecision, RunRecord } from "../types.js";
import { makeRunStoreJobLike } from "../run-store-job.js";
import type { RunStoreJob } from "../run-store-job.js";
import { approvalRecordOf } from "../decision.js";
import { parseEntraObjectId, parseEntraPrincipal } from "../../domain/entra-guid.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import { markTeam } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { oidOf, unwrap } from "./fixtures/identity-generators.js";

const RUN = "run-1" as RunId;
const EXECUTION_FENCES = createRunExecutionFenceAuthority();
const LEASE = createRunLeaseAuthority().issuer.issue(
  RUN,
  "test-owner",
  new AbortController().signal,
);
type Envelope = KernelCheckpoint<DagPhase, DagMachineContextPersisted>;
const ordinal = (n: number): TransitionOrdinal => unwrap(parseTransitionOrdinal(n));
const GATE = {
  nodeId: "review" as NodeId,
  output: null,
  prompt: nonEmptyString("Approve?"),
  pendingReviews: [],
  wave: 1,
} as const;
const VALID_CONTEXT: DagMachineContextPersisted = {
  waves: [[GATE.nodeId]],
  edges: [],
  unconditionalAdj: new Map(),
  outputNodeId: GATE.nodeId,
  retries: new Map(),
  retryConfigs: new Map(),
  defaultRetryLimit: undefined,
  retryLimits: undefined,
  humanReviewNodeIds: new Set([GATE.nodeId]),
  humanReviewPrompts: new Map([[GATE.nodeId, GATE.prompt]]),
  activeNodeIds: new Set([GATE.nodeId]),
  confidenceByNode: new Map(),
  outputs: new Map(),
  initialInput: null,
  priorWitnesses: new Map(),
  freshnessCompletedNodeIds: new Set(),
  freshnessExecutionEpoch: freshnessExecutionEpoch(0),
};
const VALID_PHASES: Record<DagPhase["kind"], DagPhase> = {
  pending: { kind: "pending" },
  running: { kind: "running", wave: 0 },
  "awaiting-human": { kind: "awaiting-human", ...GATE },
  suspended: { kind: "suspended", ...GATE },
  retrying: { kind: "retrying", wave: 0, nodeId: GATE.nodeId, attempt: 1, nextDelayMs: 10 },
  "retrying-hook": { kind: "retrying-hook", ...GATE, attempt: 1, nextDelayMs: 10 },
  parked: {
    kind: "parked",
    wave: 0,
    nodeId: GATE.nodeId,
    error: {
      kind: "authority-unavailable",
      scope: "dynamics:accounts.read",
      agentClientId: "agent-park",
      cause: { kind: "reauthorization-required", reason: "refused" },
    },
  },
  succeeded: { kind: "succeeded", output: null },
  failed: { kind: "failed", error: { kind: "aborted", reason: "test" } },
};
const envelope = (kind: DagPhase["kind"], transitions: TransitionOrdinal = GENESIS_TRANSITIONS): Envelope => ({
  state: { ...VALID_PHASES[kind] } as DagPhase,
  context: VALID_CONTEXT,
  transitions,
});
const initial = toJson(envelope("pending"));

/** Unwrap a successful construction, failing the test loudly otherwise. */
const expectJob = (r: Result<RunStoreJob, unknown>): RunStoreJob => {
  if (!r.ok) throw new Error(`expected ok JobLike, got err: ${JSON.stringify(r.error)}`);
  return r.value;
};

const startJob = async (job: RunExecutionJob) => {
  const started = await job.startSlice(30_000);
  if (!started.ok) throw new Error(`expected slice start, got ${started.error.kind}`);
  return started.value;
};

/** A run store whose saveCheckpoint outcome is configurable; records each envelope it was asked to persist. */
const fakeStore = (saveResult: () => ReturnType<RunStorePort["saveCheckpoint"]>) => {
  const saved: string[] = [];
  const envelopes: CheckpointEnvelope[] = [];
  const port: RunStorePort = {
    async create() { return ok({ kind: "created" }); },
    async get() { return ok(null as RunRecord | null); },
    async getMetadata() { return ok(null); },
    async beginExecution(lease) {
      return ok(EXECUTION_FENCES.issue(lease.runId, "test-execution"));
    },
    async saveCheckpoint(_lease, _fence, envelope) {
      saved.push(envelope.checkpoint);
      envelopes.push(envelope);
      return saveResult();
    },
    async setStatus() { return ok(undefined); },
    async countActiveRuns() { return ok(0); },
    async listActiveRunIds() { return ok([]); },
    // The job never re-authorizes a run: the service's reauthorizeRun alone reads a version and marks it.
    async getRunVersioned() { throw new Error("the job never reads a run's version"); },
    async markReauthorized() { throw new Error("the job never re-authorizes a run"); },
  };
  return { port, saved, envelopes };
};

/** The job over a stored checkpoint string with no approvals yet, unless given. */
const jobOver = (
  port: RunStorePort,
  checkpoint: string,
  approvals: readonly ApprovalRecord[] = [],
) => makeRunStoreJobLike(port, LEASE, { checkpoint, approvals });

const APPROVER_OID = unwrap(parseEntraObjectId("11111111-2222-3333-4444-555555555555"));
const DECIDED_AT = epochMsOf(1_700_000_000_000);
const TEAMS_DECISION: HitlDecision = {
  channel: "teams",
  approver: { kind: "teams-user", aadObjectId: APPROVER_OID },
  teamsActivityId: unwrap(parseTeamsActivityId("activity-1")),
  action: { kind: "approve" },
  decidedAtMs: DECIDED_AT,
};
const EARLIER_RECORD: ApprovalRecord = {
  channel: "http",
  approver: { kind: "admin" },
  nodeId: "earlier" as NodeId,
  action: "reroute",
  decidedAtMs: epochMsOf(1_600_000_000_000),
};
const RESPONDED = { type: "human-responded", nodeId: GATE.nodeId, action: { kind: "approve" } } as const;

describe("makeRunStoreJobLike", () => {
  it("exposes the initial checkpoint via the sync data getter", async () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    expect(jobLike.data).toEqual(fromJson(initial) as Envelope);
  });

  it("persists each updateData (serialized) and reflects it in data", async () => {
    const { port, saved } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    const next = envelope("awaiting-human");

    await jobLike.updateData(next);

    expect(saved).toEqual([toJson(next)]);
    expect(jobLike.data).toEqual(next);
  });

  it("returns detached checkpoint snapshots from data", async () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    const exposed = jobLike.data as { state: { kind: string } };

    exposed.state.kind = "failed";

    expect(jobLike.data.state.kind).toBe("pending");
  });

  it("detaches the live checkpoint from the updateData caller after persistence", async () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    const next = envelope("awaiting-human") as Envelope & { state: { kind: string } };

    await jobLike.updateData(next);
    next.state.kind = "failed";

    expect(jobLike.data.state.kind).toBe("awaiting-human");
  });

  it("THROWS on a persist failure without advancing the local checkpoint", async () => {
    const { port } = fakeStore(() => Promise.resolve(err({ kind: "redis-unavailable", operation: "saveCheckpoint" })));
    const job = expectJob(jobOver(port, initial));
    const jobLike = await startJob(job);
    await expect(jobLike.updateData(envelope("awaiting-human"))).rejects.toThrow(/failed to persist checkpoint/);
    expect(jobLike.data).toEqual(fromJson(initial) as Envelope);
    expect(job.checkpointFailure()).toEqual({ kind: "redis-unavailable", operation: "saveCheckpoint" });
  });

  // A resumed run reads its earlier outputs back from these bytes (ADR-0126).
  it.each([
    ["a non-finite number", { score: Number.NaN }],
    ["negative zero", { delta: -0 }],
    ["a symbol key", { rows: 1, [Symbol("source")]: "crm" }],
    ["a function", { run: () => 1 }],
  ])("REFUSES to save a node output with %s, which a resume would read back changed", async (_label, output) => {
    const { port, saved } = fakeStore(() => Promise.resolve(ok(undefined)));
    const job = expectJob(jobOver(port, initial));
    const jobLike = await startJob(job);
    const next = envelope("awaiting-human");
    const altered = { ...next, context: { ...next.context, outputs: new Map<NodeId, unknown>([["fetch" as NodeId, output]]) } };

    await expect(jobLike.updateData(altered)).rejects.toThrow(/node output cannot be saved exactly/);

    expect(saved).toEqual([]);
    expect(jobLike.data).toEqual(fromJson(initial) as Envelope);
    expect(job.checkpointFailure()).toMatchObject({
      kind: "internal-invariant-violated",
      message: expect.stringContaining("output of node 'fetch' would not survive a resume"),
    });
  });

  it("saves a node output with Map, Set, Date and undefined exactly", async () => {
    const { port, saved } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    const next = envelope("awaiting-human");
    const output = { byId: new Map([["a", new Set([1])]]), at: new Date(0), missing: undefined };
    await jobLike.updateData({ ...next, context: { ...next.context, outputs: new Map<NodeId, unknown>([["fetch" as NodeId, output]]) } });
    const reread = await startJob(expectJob(jobOver(port, saved[0] ?? "")));
    expect(reread.data.context.outputs.get("fetch" as NodeId)).toEqual(output);
  });

  it("REJECTS a checkpoint with malformed JSON (parse-don't-validate)", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const result = jobOver(port, "{not json");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      expect(result.error).toMatchObject({ message: expect.stringContaining("malformed JSON") });
    }
  });

  it("ACCEPTS complete representatives of every DagPhase variant", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    for (const phase of Object.values(VALID_PHASES)) {
      expect(jobOver(port, toJson({ state: phase, context: VALID_CONTEXT })).ok).toBe(true);
    }
  });

  it("REJECTS a checkpoint whose state.kind is not a known DagPhase (corrupt discriminant)", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const corrupt = toJson({ state: { kind: "totally-bogus" }, context: VALID_CONTEXT });
    const result = jobOver(port, corrupt);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      expect(result.error).toMatchObject({ message: expect.stringContaining("invalid envelope shape") });
    }
  });

  it("REJECTS known DagPhase discriminants whose variant-required fields are missing", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const incompleteKinds = [
      "running",
      "awaiting-human",
      "suspended",
      "retrying",
      "retrying-hook",
      "parked",
      "succeeded",
      "failed",
    ] as const satisfies readonly Exclude<DagPhase["kind"], "pending">[];

    for (const kind of incompleteKinds) {
      const result = jobOver(port, toJson({ state: { kind }, context: VALID_CONTEXT }));
      expect(result.ok, `${kind} was accepted without its required payload`).toBe(false);
    }
  });

  it("REJECTS negative or fractional phase indexes, attempts, and delays", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const invalidStates: readonly unknown[] = [
      { kind: "running", wave: -1 },
      { kind: "running", wave: 0.5 },
      { ...VALID_PHASES.suspended, wave: -1 },
      { ...VALID_PHASES.retrying, attempt: 0 },
      { ...VALID_PHASES.retrying, attempt: 1.5 },
      { ...VALID_PHASES.retrying, nextDelayMs: -1 },
      { ...VALID_PHASES["retrying-hook"], nextDelayMs: 0.5 },
    ];

    for (const state of invalidStates) {
      const result = jobOver(port, toJson({ state, context: VALID_CONTEXT }));
      expect(result.ok, `invalid numeric phase payload was accepted: ${JSON.stringify(state)}`).toBe(false);
    }
  });

  it("round-trips a parked checkpoint (LC-3 park seam) through updateData, data and a re-read", async () => {
    const { port, saved } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    const parked = envelope("parked");

    await jobLike.updateData(parked);

    expect(jobLike.data).toEqual(parked);
    const reread = await startJob(expectJob(jobOver(port, saved[0] ?? "")));
    expect(reread.data).toEqual(parked);
  });

  it("REJECTS a parked phase whose wave, node id or error is invalid", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const invalidStates: readonly unknown[] = [
      { ...VALID_PHASES.parked, wave: -1 },
      { ...VALID_PHASES.parked, wave: 0.5 },
      { ...VALID_PHASES.parked, nodeId: "not a node id" },
      { ...VALID_PHASES.parked, error: { kind: "totally-bogus" } },
      { ...VALID_PHASES.parked, error: undefined },
    ];

    for (const state of invalidStates) {
      const result = jobOver(port, toJson({ state, context: VALID_CONTEXT }));
      expect(result.ok, `invalid parked phase was accepted: ${JSON.stringify(state)}`).toBe(false);
    }
  });

  it("round-trips a suspended checkpoint and its transition ordinal through updateData, data and a re-read", async () => {
    const { port, saved } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial)));
    const suspended = envelope("suspended", ordinal(7));

    await jobLike.updateData(suspended);

    expect(jobLike.data).toEqual(suspended);
    const reread = await startJob(expectJob(jobOver(port, saved[0] ?? "")));
    expect(reread.data).toEqual(suspended);
    expect<number>(reread.data.transitions).toBe(7);
  });

  it("reads a checkpoint persisted before transition ordinals (no transitions field) at the genesis ordinal", async () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const legacy = toJson({ state: { kind: "suspended", ...GATE }, context: VALID_CONTEXT });
    expect(legacy).not.toContain("transitions");

    const jobLike = await startJob(expectJob(jobOver(port, legacy)));

    expect(jobLike.data.state).toEqual({ kind: "suspended", ...GATE });
    expect(jobLike.data.transitions).toBe(GENESIS_TRANSITIONS);
  });

  it("REJECTS a checkpoint whose transition ordinal is present but not a non-negative safe integer", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const invalidOrdinals: readonly unknown[] = [-1, 1.5, "1", Number.NaN, null, undefined, true, {}, Number.MAX_SAFE_INTEGER + 1];

    for (const transitions of invalidOrdinals) {
      const result = jobOver(port, toJson({ state: VALID_PHASES.suspended, context: VALID_CONTEXT, transitions }));
      expect(result.ok, `invalid transition ordinal was accepted: ${String(transitions)}`).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({
          kind: "internal-invariant-violated",
          message: expect.stringContaining("invalid envelope shape"),
        });
      }
    }
  });

  it("REJECTS gate phases carrying a blank review prompt", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    for (const prompt of ["", "   \n\t"]) {
      const result = jobOver(port, toJson({
        state: { ...VALID_PHASES.suspended, prompt },
        context: VALID_CONTEXT,
      }));
      expect(result.ok, `blank prompt was accepted: ${JSON.stringify(prompt)}`).toBe(false);
    }
  });

  it("REJECTS gate phases carrying an invalid branded node id", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const result = jobOver(port, toJson({
      state: { ...VALID_PHASES.suspended, nodeId: "not a node id" },
      context: VALID_CONTEXT,
    }));
    expect(result.ok).toBe(false);
  });

  it("REJECTS a context missing any required persisted field", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    for (const field of Object.keys(VALID_CONTEXT)) {
      const context: Record<string, unknown> = { ...VALID_CONTEXT };
      delete context[field];
      const result = jobOver(port, toJson({
        state: { kind: "pending" },
        context,
      }));
      expect(result.ok, `context without '${field}' was accepted`).toBe(false);
    }
  });

  it("REJECTS wrong container shapes inside persisted context", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const corruptions: ReadonlyArray<readonly [keyof DagMachineContextPersisted, unknown]> = [
      ["waves", {}],
      ["outputs", {}],
      ["retries", []],
      ["retryConfigs", {}],
      ["activeNodeIds", []],
      ["humanReviewNodeIds", []],
      ["humanReviewPrompts", {}],
      ["unconditionalAdj", {}],
      ["confidenceByNode", {}],
      ["priorWitnesses", {}],
      ["freshnessCompletedNodeIds", []],
      ["freshnessExecutionEpoch", -1],
    ];
    for (const [field, value] of corruptions) {
      const result = jobOver(port, toJson({
        state: { kind: "pending" },
        context: { ...VALID_CONTEXT, [field]: value },
      }));
      expect(result.ok, `context with corrupt '${field}' was accepted`).toBe(false);
    }
  });

  it("REJECTS a checkpoint missing the state/context envelope shape", () => {
    const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
    const result = jobOver(port, toJson({ state: { kind: "pending" } }));
    expect(result.ok).toBe(false);
  });
});

const ALICE_SUB = unwrap(parseRealmSubject("realm-alice"));
const ALICE_ENTRA = unwrap(parseEntraPrincipal({ oid: "11111111-2222-4333-8444-555555555555", tid: "99999999-8888-4777-8666-555555555555" }));
const CLICKER_OID = oidOf("aaaaaaaa-0000-4000-8000-00000000000a");
const ACTIVITY = unwrap(parseTeamsActivityId("f:activity-1"));

/**
 * Every approver kind a decision can name, with the exact actor text the gate
 * resolves with: the framework records it as who decided.
 */
const APPROVERS: readonly { readonly channel: ApprovalChannel; readonly actor: string }[] = [
  { channel: { channel: "http", approver: { kind: "realm-user", realmSub: ALICE_SUB, entra: ALICE_ENTRA } }, actor: "realm user realm-alice" },
  { channel: { channel: "http", approver: { kind: "team", team: markTeam("sales") } }, actor: "team sales" },
  { channel: { channel: "http", approver: { kind: "admin" } }, actor: "admin" },
  {
    channel: { channel: "teams", approver: { kind: "teams-user", aadObjectId: CLICKER_OID }, teamsActivityId: ACTIVITY },
    actor: "teams user aaaaaaaa-0000-4000-8000-00000000000a",
  },
];

/** Every action kind, each carrying every field its kind can carry. */
const ACTIONS: readonly DecidedAction[] = [
  { kind: "approve" },
  { kind: "approve-with-edit", newOutput: { edited: true, recipients: ["ops"] } },
  { kind: "reject", reason: "wrong recipients" },
  { kind: "reroute", targetNodeId: "draft" as NodeId, reason: "redo the draft" },
];

describe("makeRunStoreJobLike — approvals beside the checkpoint (FR-028)", () => {
  /** The job over `initial` holding `decision` for the gate, as the review hook delivers it. */
  const holding = (port: RunStorePort, decision: HitlDecision, approvals: readonly ApprovalRecord[] = []): RunStoreJob => {
    const job = expectJob(jobOver(port, initial, approvals));
    job.deliver(GATE.nodeId, decision);
    return job;
  };

  for (const { channel, actor } of APPROVERS) {
    for (const action of ACTIONS) {
      it(`AS-043: delivering a ${action.kind} by the ${channel.approver.kind} approver answers the whole action, its actor '${actor}'`, () => {
        const { port } = fakeStore(() => Promise.resolve(ok(undefined)));
        const job = expectJob(jobOver(port, initial));
        // Every field of the action passes through (newOutput, reason, targetNodeId), plus the approver as actor.
        expect(job.deliver(GATE.nodeId, { ...channel, action, decidedAtMs: DECIDED_AT })).toEqual({ ...action, actor });
      });
    }
  }

  it("AS-043: a consumed decision's ApprovalRecord is written in the one checkpoint write past its gate, after the run's earlier approvals", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(holding(port, TEAMS_DECISION, [EARLIER_RECORD]));
    const past = envelope("running");

    await jobLike.appendEvent(RESPONDED, "k1");
    await jobLike.updateData(past);

    expect(envelopes).toEqual([{ checkpoint: toJson(past), approvals: [EARLIER_RECORD, approvalRecordOf(GATE.nodeId, TEAMS_DECISION)] }]);
  });

  it("AS-043: the record is written once: later transitions carry the committed approvals unchanged", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(holding(port, TEAMS_DECISION));
    const recorded = [approvalRecordOf(GATE.nodeId, TEAMS_DECISION)];

    await jobLike.appendEvent(RESPONDED, "k1");
    await jobLike.updateData(envelope("running"));
    await jobLike.appendEvent({ type: "wave-completed", wave: 0 }, "k2");
    await jobLike.updateData(envelope("succeeded"));

    expect(envelopes.map((e) => e.approvals)).toEqual([recorded, recorded]);
  });

  it("AS-043: an event appended between the consumed decision and its checkpoint write does not drop the staged record", async () => {
    // The kernel today appends exactly one event before each updateData, but
    // nothing in the JobLike contract says so: an event that lands between the
    // human-responded event and the write that persists it must not discard
    // the consumed decision's ApprovalRecord.
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(holding(port, TEAMS_DECISION));

    await jobLike.appendEvent(RESPONDED, "k1");
    await jobLike.appendEvent({ type: "node-started", nodeId: "next" }, "k2");
    await jobLike.updateData(envelope("running"));

    expect(envelopes.map((e) => e.approvals)).toEqual([[approvalRecordOf(GATE.nodeId, TEAMS_DECISION)]]);
  });

  it("AS-043: two gates consumed before one checkpoint write are both recorded, in the order consumed", async () => {
    const second = "review-2" as NodeId;
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const job = holding(port, TEAMS_DECISION);
    job.deliver(second, { ...TEAMS_DECISION, action: { kind: "reject", reason: "no" } });
    const jobLike = await startJob(job);

    await jobLike.appendEvent(RESPONDED, "k1");
    await jobLike.appendEvent({ ...RESPONDED, nodeId: second }, "k2");
    await jobLike.updateData(envelope("running"));

    expect(envelopes.map((e) => e.approvals)).toEqual([[
      approvalRecordOf(GATE.nodeId, TEAMS_DECISION),
      approvalRecordOf(second, { ...TEAMS_DECISION, action: { kind: "reject", reason: "no" } }),
    ]]);
  });

  it("AS-043: an event that consumed no decision writes the stored approvals as they were", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(expectJob(jobOver(port, initial, [EARLIER_RECORD])));

    await jobLike.appendEvent({ type: "node-started", nodeId: GATE.nodeId }, "k1");
    await jobLike.updateData(envelope("running"));

    expect(envelopes.map((e) => e.approvals)).toEqual([[EARLIER_RECORD]]);
  });

  it("AS-043: a refused checkpoint write commits neither the checkpoint nor the approval, and a new slice stages nothing left over", async () => {
    const outcomes = [err({ kind: "run-lease-lost", runId: RUN } as const), ok(undefined)];
    const { port, envelopes } = fakeStore(() => Promise.resolve(outcomes.shift() ?? ok(undefined)));
    const job = holding(port, TEAMS_DECISION);
    const first = await startJob(job);

    await first.appendEvent(RESPONDED, "k1");
    await expect(first.updateData(envelope("running"))).rejects.toThrow(/failed to persist checkpoint/);
    expect(first.data).toEqual(fromJson(initial) as Envelope);
    expect(job.checkpointFailure()).toEqual({ kind: "run-lease-lost", runId: RUN });

    const second = await startJob(job);
    await second.updateData(envelope("running"));
    expect(envelopes.map((e) => e.approvals)).toEqual([[approvalRecordOf(GATE.nodeId, TEAMS_DECISION)], []]);
  });

  it("AS-043: a gate consuming a decision this pass never delivered fails the slice closed with an invariant violation, writing nothing", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const job = expectJob(jobOver(port, initial));
    const jobLike = await startJob(job);

    await expect(jobLike.appendEvent(RESPONDED, "k1")).rejects.toThrow(/no delivered decision to record/);
    expect(job.checkpointFailure()).toMatchObject({ kind: "internal-invariant-violated" });
    expect(envelopes).toEqual([]);
  });

  it("AS-043: a human-responded event with a malformed node id is not a consumed decision", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const jobLike = await startJob(holding(port, TEAMS_DECISION));

    await jobLike.appendEvent({ ...RESPONDED, nodeId: "not a node id" }, "k1");
    await jobLike.updateData(envelope("running"));

    expect(envelopes.map((e) => e.approvals)).toEqual([[]]);
  });

  it("AS-043: a reject's record is appended beside the last persisted checkpoint, once across retried passes", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const job = holding(port, TEAMS_DECISION, [EARLIER_RECORD]);
    await startJob(job);

    expect(await job.recordRejection(GATE.nodeId)).toEqual(ok(undefined));
    expect(await job.recordRejection(GATE.nodeId)).toEqual(ok(undefined));

    expect(envelopes).toEqual([{ checkpoint: initial, approvals: [EARLIER_RECORD, approvalRecordOf(GATE.nodeId, TEAMS_DECISION)] }]);
  });

  it("AS-043: a refused reject record is the store's error, and a retry writes it", async () => {
    const outcomes = [err({ kind: "run-lease-lost", runId: RUN } as const), ok(undefined)];
    const { port, envelopes } = fakeStore(() => Promise.resolve(outcomes.shift() ?? ok(undefined)));
    const job = holding(port, TEAMS_DECISION);
    await startJob(job);

    expect(await job.recordRejection(GATE.nodeId)).toEqual(err({ kind: "run-lease-lost", runId: RUN }));
    expect(await job.recordRejection(GATE.nodeId)).toEqual(ok(undefined));
    expect(envelopes.map((e) => e.approvals)).toEqual([[approvalRecordOf(GATE.nodeId, TEAMS_DECISION)], [approvalRecordOf(GATE.nodeId, TEAMS_DECISION)]]);
  });

  it("AS-043: a reject with no delivered decision, or before any slice started, is an invariant violation writing nothing", async () => {
    const { port, envelopes } = fakeStore(() => Promise.resolve(ok(undefined)));
    const undelivered = expectJob(jobOver(port, initial));
    await startJob(undelivered);
    const unstarted = holding(port, TEAMS_DECISION);

    const results = [await undelivered.recordRejection(GATE.nodeId), await unstarted.recordRejection(GATE.nodeId)];

    expect(results.map((r) => !r.ok && r.error.kind)).toEqual(["internal-invariant-violated", "internal-invariant-violated"]);
    expect(envelopes).toEqual([]);
  });
});
