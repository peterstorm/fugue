/**
 * Run-store-backed `JobLike` (ADR-0060): the kernel checkpoints through the
 * durable `RunStorePort`, so a run survives queue retention and resumes from
 * the store.
 *
 * The checkpoint is deserialized once and kept local, so the kernel's sync
 * `data` getter needs no Redis I/O. A persist failure aborts the kernel by
 * throwing (JobLike has no Result channel) while a side channel keeps the typed
 * `HostError`; it must not retry from the prior checkpoint, since execution may
 * already have produced side effects.
 *
 * The stored checkpoint is parsed, never cast: its `state.kind` seeds the
 * exhaustive `dagTransition` match, so a torn or hand-edited one is refused as
 * `internal-invariant-violated` rather than throwing a raw NonExhaustiveError.
 * `wrapDagJobLike` strips closures before `updateData`, so the serialized
 * context is plain data. Node outputs are the author's, so each is proved to
 * restore exactly before it is saved (ADR-0126).
 */

import { isDeepStrictEqual } from "node:util";
import {
  toJson,
  tryFromJson,
  tryNodeId,
} from "@fuguejs/framework";
import { parseDagCheckpoint } from "@fuguejs/framework/advanced";
import type {
  DagMachineContextPersisted,
  DagPhase,
  HumanReviewOutcome,
  JobLike,
  NodeId,
} from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { RunExecutionFence, RunExecutionJob, RunLease, RunStorePort } from "./ports.js";
import type { ApprovalRecord, HitlDecision, RunRecord } from "./types.js";
import { proveRestorable } from "../adapters/node-checkpoint-encoding.js";
import { approverDisplayOf } from "./approval-display.js";
import { approvalRecordOf } from "./decision.js";
import { isJsonObject } from "./json-object.js";
import { parseStoredCheckpoint } from "./stored-checkpoint.js";
import type { StoredCheckpoint } from "./stored-checkpoint.js";

type Envelope = StoredCheckpoint;

const parseNodeId = (value: unknown): NodeId | null => {
  if (typeof value !== "string") return null;
  const parsed = tryNodeId(value);
  return parsed.ok ? parsed.value : null;
};

const envelopeSnapshot = (serialized: string): Envelope => {
  const parsed = tryFromJson(serialized);
  const envelope = parsed.ok ? parseDagCheckpoint(parsed.value) : parsed;
  if (!envelope.ok) {
    throw new Error("makeRunStoreJobLike: framework-authored checkpoint failed its own envelope parser");
  }
  return envelope.value;
};

/**
 * A job over the run store, seeded from the run's stored checkpoint and
 * approvals. Each checkpoint is persisted with the run's approvals in one write
 * (FR-028). `err(internal-invariant-violated)` if the stored checkpoint is corrupt.
 */
export const makeRunStoreJobLike = (
  runStore: RunStorePort,
  lease: RunLease,
  stored: Pick<RunRecord, "checkpoint" | "approvals">,
): Result<RunStoreJob, HostError> => {
  const initialEnvelope = parseStoredCheckpoint(lease.runId, stored.checkpoint);
  if (!initialEnvelope.ok) return initialEnvelope;

  const checkpoint: RunCheckpoint = {
    runStore,
    lease,
    delivered: new Map(),
    envelope: initialEnvelope.value,
    approvals: stored.approvals,
    staged: [],
    fence: undefined,
    failure: null,
  };
  return ok({
    startSlice: async (timeoutMs) => {
      checkpoint.failure = null;
      checkpoint.staged = [];
      const fence = await runStore.beginExecution(lease, timeoutMs);
      if (!fence.ok) return fence;
      checkpoint.fence = fence.value;
      return ok(sliceJobLike(checkpoint, fence.value));
    },
    checkpointFailure: () => checkpoint.failure,
    deliver: (nodeId, decision) => {
      checkpoint.delivered.set(nodeId, decision);
      return { ...decision.action, actor: approverDisplayOf(decision.approver) };
    },
    recordRejection: (nodeId) => recordRejection(checkpoint, nodeId),
  });
};

/** The executor's job plus what the service puts on a run's record beside the kernel's checkpoints (FR-028). */
export interface RunStoreJob extends RunExecutionJob {
  /**
   * Take delivery of the decision a gate resolves with, and answer the kernel's
   * outcome for it. The outcome comes from here alone, so a gate cannot resolve
   * with a decision this job does not hold for its `ApprovalRecord`.
   */
  readonly deliver: (nodeId: NodeId, decision: HitlDecision) => HumanReviewOutcome;
  /**
   * Record a reject once the slice failed `rejected`: the kernel checkpoints
   * no failed state, so no checkpoint write carries its `ApprovalRecord`.
   */
  readonly recordRejection: (nodeId: NodeId) => Promise<Result<void, HostError>>;
}

/** Idempotent: a retried pass re-delivers the same decision, and a record already last is not appended again. */
const recordRejection = async (checkpoint: RunCheckpoint, nodeId: NodeId): Promise<Result<void, HostError>> => {
  const decision = checkpoint.delivered.get(nodeId);
  if (decision === undefined || checkpoint.fence === undefined) {
    return err(internalInvariantViolated(
      `gate '${nodeId}' rejected without a delivered decision in a started slice`,
      { runId: checkpoint.lease.runId, nodeId },
    ));
  }
  const record = approvalRecordOf(nodeId, decision);
  if (isDeepStrictEqual(checkpoint.approvals.at(-1), record)) return ok(undefined);
  const approvals = [...checkpoint.approvals, record];
  const persisted = await checkpoint.runStore.saveCheckpoint(checkpoint.lease, checkpoint.fence, {
    checkpoint: toJson(checkpoint.envelope),
    approvals,
  });
  if (!persisted.ok) return persisted;
  checkpoint.approvals = approvals;
  return ok(undefined);
};

/** One run's checkpoint as every slice's handle shares it. */
interface RunCheckpoint {
  readonly runStore: RunStorePort;
  readonly lease: RunLease;
  /** By gate, for this worker pass: a retried pass re-reads and re-delivers its decision. */
  readonly delivered: Map<NodeId, HitlDecision>;
  envelope: Envelope;
  approvals: readonly ApprovalRecord[];
  /**
   * Records of decisions consumed since the last persisted checkpoint. Only a
   * persisted write or a new slice (which re-reads every unconsumed decision) empties it.
   */
  staged: readonly ApprovalRecord[];
  fence: RunExecutionFence | undefined;
  failure: HostError | null;
}

const consumedGateOf = (event: unknown): NodeId | null =>
  isJsonObject(event) && event.type === "human-responded" ? parseNodeId(event.nodeId) : null;

/** JobLike has no Result channel: keep the typed error for the executor and throw to abort the kernel. */
const failCheckpoint = (checkpoint: RunCheckpoint, failure: HostError, what: string): never => {
  checkpoint.failure = failure;
  throw new Error(`makeRunStoreJobLike: ${what} for run '${checkpoint.lease.runId}': ${failure.kind}`, { cause: failure });
};

/** The first node output that the saved checkpoint would restore as a different value, and why. */
const alteredOutputOf = ({ context }: Envelope): { readonly nodeId: NodeId; readonly reason: string } | null => {
  for (const [nodeId, output] of context.outputs) {
    const restorable = proveRestorable(output);
    if (!restorable.ok) return { nodeId, reason: restorable.error };
  }
  return null;
};

const sliceJobLike = (
  checkpoint: RunCheckpoint,
  fence: RunExecutionFence,
): JobLike<DagPhase, unknown, DagMachineContextPersisted> => ({
  get data(): Envelope {
    return envelopeSnapshot(toJson(checkpoint.envelope));
  },
  async updateData(d: Envelope): Promise<void> {
    const altered = alteredOutputOf(d);
    if (altered !== null) {
      return failCheckpoint(
        checkpoint,
        internalInvariantViolated(
          `output of node '${altered.nodeId}' would not survive a resume: ${altered.reason}`,
          { runId: checkpoint.lease.runId, nodeId: altered.nodeId },
        ),
        "node output cannot be saved exactly",
      );
    }
    const serialized = toJson(d);
    const nextEnvelope = envelopeSnapshot(serialized);
    const approvals = [...checkpoint.approvals, ...checkpoint.staged];
    // The checkpoint past a gate and its ApprovalRecord are one write (FR-028):
    // a refused write leaves neither, and the decision is re-read on resume.
    const persisted = await checkpoint.runStore.saveCheckpoint(checkpoint.lease, fence, { checkpoint: serialized, approvals });
    if (!persisted.ok) failCheckpoint(checkpoint, persisted.error, "failed to persist checkpoint");
    checkpoint.envelope = nextEnvelope;
    checkpoint.approvals = approvals;
    checkpoint.staged = [];
  },
  async updateProgress(): Promise<void> {
    // No-op: run progress is surfaced via RunStatus.
  },
  async appendEvent(event: unknown): Promise<void> {
    // No per-transition journal (ADR-0060). A consumed decision's
    // ApprovalRecord is staged for the kernel's next checkpoint write.
    const nodeId = consumedGateOf(event);
    if (nodeId === null) return;
    const decision = checkpoint.delivered.get(nodeId);
    if (decision === undefined) {
      return failCheckpoint(
        checkpoint,
        internalInvariantViolated(`gate '${nodeId}' consumed a decision this pass never delivered`, { runId: checkpoint.lease.runId, nodeId }),
        "no delivered decision to record",
      );
    }
    checkpoint.staged = [...checkpoint.staged, approvalRecordOf(nodeId, decision)];
  },
});
