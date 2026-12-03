/**
 * Run-store-backed `JobLike` (ADR-0060). The framework's resumable kernel
 * checkpoints `{state, context, transitions}` after every transition through this handle; we
 * back it with the durable `RunStorePort` rather than a queue backend's job
 * data, so a run survives queue retention and resumes from the store.
 *
 * The kernel reads `data` synchronously and writes via async `updateData`. We
 * deserialize the checkpoint once at construction and keep it local, so the
 * sync `data` getter avoids Redis I/O while returning a validated detached
 * snapshot; each `updateData` re-serializes and persists it with the run's
 * approvals (the consumed decisions' `ApprovalRecord`s, FR-028). A
 * persist failure aborts the kernel through JobLike's required throwing shell,
 * while a side channel retains the typed `HostError` so the host executor can
 * terminalize the run with an actionable diagnostic. It must not retry from the
 * prior checkpoint because execution may already have produced side effects.
 *
 * Parse-don't-validate at the deserialization boundary: the checkpoint is the
 * highest-stakes value read back from Redis (its `state.kind` seeds the
 * exhaustive `dagTransition` match), so it is shape-validated like every other
 * persisted ADT (`RunMeta`, `HumanAction`, `ConversationReference`) rather than
 * `as`-cast. A torn/evicted/hand-edited checkpoint is rejected as
 * `internal-invariant-violated` instead of feeding a bad discriminant into the
 * transition (which would throw a raw NonExhaustiveError). Construction is
 * therefore fallible and returns a `Result`.
 *
 * `wrapDagJobLike` (applied inside the kernel) strips closures before calling
 * our `updateData` and re-injects the live DAG on read, so the context we
 * serialize is plain data — `toJson`/`fromJson` round-trip its Maps/Sets.
 */

import { isDeepStrictEqual } from "node:util";
import {
  PersistedFrameworkErrorSchema,
  isDagPhaseKind,
  parseCheckpointTransitions,
  toJson,
  tryFromJson,
  tryNodeId,
  asNonEmptyString,
} from "@fuguejs/framework";
import { parsePersistedDagContext } from "@fuguejs/framework/advanced";
import type {
  DagMachineContextPersisted,
  DagPhase,
  HumanGatePayload,
  JobLike,
  KernelCheckpoint,
  NodeId,
} from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { RunExecutionFence, RunExecutionJob, RunLease, RunStorePort } from "./ports.js";
import type { ApprovalRecord, HitlDecision, RunRecord } from "./types.js";
import { approvalRecordOf } from "./decision.js";

/** The kernel checkpoint as the run store persists it, transition ordinal included. */
type Envelope = KernelCheckpoint<DagPhase, DagMachineContextPersisted>;
type DagPhaseParserMap = {
  readonly [Kind in DagPhase["kind"]]: (
    state: Readonly<Record<string, unknown>>,
  ) => Extract<DagPhase, { readonly kind: Kind }> | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const positiveInteger = (value: unknown): value is number =>
  nonNegativeInteger(value) && value > 0;

const parseNodeId = (value: unknown): NodeId | null => {
  if (typeof value !== "string") return null;
  const parsed = tryNodeId(value);
  return parsed.ok ? parsed.value : null;
};

const parseHumanGatePayload = (
  state: Readonly<Record<string, unknown>>,
): HumanGatePayload | null => {
  const nodeId = parseNodeId(state.nodeId);
  if (
    nodeId === null ||
    !Object.hasOwn(state, "output") ||
    typeof state.prompt !== "string" ||
    !Array.isArray(state.pendingReviews) ||
    !nonNegativeInteger(state.wave)
  ) {
    return null;
  }
  const prompt = asNonEmptyString(state.prompt);
  if (prompt === undefined) return null;
  const pendingReviews: NodeId[] = [];
  for (const rawNodeId of state.pendingReviews) {
    const parsed = parseNodeId(rawNodeId);
    if (parsed === null) return null;
    pendingReviews.push(parsed);
  }
  return {
    nodeId,
    output: state.output,
    prompt,
    pendingReviews,
    wave: state.wave,
  };
};

/**
 * Complete wire parsers for every `DagPhase` variant. The record key domain is
 * compiler-checked against `DagPhase["kind"]`, so adding a phase without its
 * required-field parser fails typecheck instead of weakening checkpoint reads.
 */
const DAG_PHASE_PARSERS = {
  pending: () => ({ kind: "pending" }),
  running: (state) =>
    nonNegativeInteger(state.wave) ? { kind: "running", wave: state.wave } : null,
  "awaiting-human": (state) => {
    const payload = parseHumanGatePayload(state);
    return payload === null ? null : { kind: "awaiting-human", ...payload };
  },
  suspended: (state) => {
    const payload = parseHumanGatePayload(state);
    return payload === null ? null : { kind: "suspended", ...payload };
  },
  retrying: (state) => {
    const nodeId = parseNodeId(state.nodeId);
    return nodeId !== null &&
      nonNegativeInteger(state.wave) &&
      positiveInteger(state.attempt) &&
      nonNegativeInteger(state.nextDelayMs)
      ? {
          kind: "retrying",
          wave: state.wave,
          nodeId,
          attempt: state.attempt,
          nextDelayMs: state.nextDelayMs,
        }
      : null;
  },
  "retrying-hook": (state) => {
    const payload = parseHumanGatePayload(state);
    return payload !== null && positiveInteger(state.attempt) && nonNegativeInteger(state.nextDelayMs)
      ? {
          kind: "retrying-hook",
          ...payload,
          attempt: state.attempt,
          nextDelayMs: state.nextDelayMs,
        }
      : null;
  },
  // The framework park seam (LC-3, AD-13): parked at a node on a failure the
  // run's park predicate classified; the error is parsed like `failed`'s.
  parked: (state) => {
    const nodeId = parseNodeId(state.nodeId);
    const error = PersistedFrameworkErrorSchema.safeParse(state.error);
    return nodeId !== null && nonNegativeInteger(state.wave) && error.success
      ? { kind: "parked", wave: state.wave, nodeId, error: error.data }
      : null;
  },
  succeeded: (state) =>
    Object.hasOwn(state, "output") ? { kind: "succeeded", output: state.output } : null,
  failed: (state) => {
    const error = PersistedFrameworkErrorSchema.safeParse(state.error);
    return error.success ? { kind: "failed", error: error.data } : null;
  },
} satisfies DagPhaseParserMap;

const parseDagPhase = (value: unknown): DagPhase | null => {
  if (!isRecord(value) || !isDagPhaseKind(value.kind)) return null;
  return DAG_PHASE_PARSERS[value.kind](value);
};

/**
 * Parse a deserialized checkpoint into the trusted execution envelope. The
 * kernel's transition ordinal is parsed like the phase: a checkpoint written
 * before the kernel persisted ordinals has none and reads as genesis (its
 * events were keyed by a different preimage, and this store journals no keyed
 * events), while a present but invalid one is corrupt.
 */
const parseEnvelope = (value: unknown): Envelope | null => {
  if (!isRecord(value)) return null;
  const state = parseDagPhase(value.state);
  if (state === null) return null;
  const transitions = parseCheckpointTransitions(value);
  if (!transitions.ok) return null;
  const context = parsePersistedDagContext(value.context);
  return context.ok ? { state, context: context.value, transitions: transitions.value } : null;
};

const envelopeSnapshot = (serialized: string): Envelope => {
  const parsed = tryFromJson(serialized);
  const envelope = parsed.ok ? parseEnvelope(parsed.value) : null;
  if (envelope === null) {
    throw new Error("makeRunStoreJobLike: framework-authored checkpoint failed its own envelope parser");
  }
  return envelope;
};

/**
 * The decisions one worker pass's review hook handed the kernel, by gate
 * (FR-028). The `human-responded` event that consumes one stages its
 * `ApprovalRecord` from here, so the record is exactly the decision the run
 * advanced on. Per pass: a retried pass re-reads and re-delivers its decision.
 */
export interface DeliveredDecisions {
  readonly deliver: (nodeId: NodeId, decision: HitlDecision) => void;
  readonly deliveredAt: (nodeId: NodeId) => HitlDecision | undefined;
}

export const createDeliveredDecisions = (): DeliveredDecisions => {
  const delivered = new Map<NodeId, HitlDecision>();
  return {
    deliver: (nodeId, decision) => {
      delivered.set(nodeId, decision);
    },
    deliveredAt: (nodeId) => delivered.get(nodeId),
  };
};

/**
 * Build a `JobLike` over the run store for `lease.runId`, seeded from the run's
 * stored checkpoint and approvals. The returned handle persists each
 * checkpoint back to the store with the run's approvals, in one envelope
 * (FR-028): `appendEvent` stages the `ApprovalRecord` of a `human-responded`
 * event's delivered decision, and the `updateData` that follows writes it
 * with the checkpoint past the gate, or (a refused write) neither.
 * `updateProgress` is a no-op (run progress is derived from `RunStatus`), and
 * no other event is journaled (ADR-0060 Consequences).
 *
 * Returns `err(internal-invariant-violated)` if the stored checkpoint is corrupt
 * (malformed JSON or an invalid envelope shape) rather than `as`-casting it in.
 */
export const makeRunStoreJobLike = (
  runStore: RunStorePort,
  lease: RunLease,
  stored: Pick<RunRecord, "checkpoint" | "approvals">,
  delivered: Pick<DeliveredDecisions, "deliveredAt">,
): Result<RunStoreJob, HostError> => {
  const initialEnvelope = parseInitialEnvelope(lease.runId, stored.checkpoint);
  if (!initialEnvelope.ok) return initialEnvelope;

  const checkpoint: RunCheckpoint = {
    runStore,
    lease,
    delivered,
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
    recordRejection: (nodeId) => recordRejection(checkpoint, nodeId),
  });
};

/**
 * The run-store job as the service drives it: the executor's job, plus the
 * one record the kernel cannot write. A reject fails the run at its gate, and
 * the kernel checkpoints no failed state, so no `updateData` carries the
 * reject's `ApprovalRecord`; the service records it here once the slice has
 * failed `rejected` at `nodeId` (FR-028).
 */
export interface RunStoreJob extends RunExecutionJob {
  readonly recordRejection: (nodeId: NodeId) => Promise<Result<void, HostError>>;
}

/**
 * Append the delivered reject's `ApprovalRecord` beside the last persisted
 * checkpoint, under the slice's fence. Idempotent: a retried pass re-reads and
 * re-delivers the same decision, and a record already last is not appended
 * again.
 */
const recordRejection = async (checkpoint: RunCheckpoint, nodeId: NodeId): Promise<Result<void, HostError>> => {
  const decision = checkpoint.delivered.deliveredAt(nodeId);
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

/** The stored checkpoint parsed into the trusted envelope, or why it is corrupt. */
const parseInitialEnvelope = (
  runId: RunLease["runId"],
  initialCheckpoint: string,
): Result<Envelope, HostError> => {
  const parsed = tryFromJson(initialCheckpoint);
  if (!parsed.ok) {
    return err(internalInvariantViolated(
      `corrupt checkpoint for run '${runId}' (malformed JSON)`,
      { runId, error: parsed.error.message },
    ));
  }
  const initialEnvelope = parseEnvelope(parsed.value);
  if (initialEnvelope === null) {
    return err(internalInvariantViolated(
      `corrupt checkpoint for run '${runId}' (invalid envelope shape)`,
      { runId },
    ));
  }
  return ok(initialEnvelope);
};

/**
 * One run's checkpoint as every slice's handle shares it: the last persisted
 * envelope and approvals, the approvals staged by the decisions consumed since
 * that write, and the typed failure of the current slice's last persist.
 */
interface RunCheckpoint {
  readonly runStore: RunStorePort;
  readonly lease: RunLease;
  readonly delivered: Pick<DeliveredDecisions, "deliveredAt">;
  envelope: Envelope;
  approvals: readonly ApprovalRecord[];
  /**
   * The ApprovalRecords of the decisions consumed since the last persisted
   * checkpoint, in the order consumed. Only a persisted write (which carries
   * them) or a new slice (whose pass re-reads every unconsumed decision)
   * empties it: no other event drops a consumed decision's record.
   */
  staged: readonly ApprovalRecord[];
  /** The current slice's fence, once a slice has started. */
  fence: RunExecutionFence | undefined;
  failure: HostError | null;
}

/** The gate a `human-responded` event consumed a decision at, or `null` for any other event. */
const consumedGateOf = (event: unknown): NodeId | null =>
  isRecord(event) && event.type === "human-responded" ? parseNodeId(event.nodeId) : null;

/** Fail the slice closed with a typed host error the executor restores (JobLike has no Result channel). */
const failCheckpoint = (checkpoint: RunCheckpoint, failure: HostError, what: string): never => {
  checkpoint.failure = failure;
  throw new Error(`makeRunStoreJobLike: ${what} for run '${checkpoint.lease.runId}': ${failure.kind}`, { cause: failure });
};

/** The kernel's `JobLike` for one execution slice, persisting under its fence. */
const sliceJobLike = (
  checkpoint: RunCheckpoint,
  fence: RunExecutionFence,
): JobLike<DagPhase, unknown, DagMachineContextPersisted> => ({
  get data(): Envelope {
    return envelopeSnapshot(toJson(checkpoint.envelope));
  },
  async updateData(d: Envelope): Promise<void> {
    const serialized = toJson(d);
    const nextEnvelope = envelopeSnapshot(serialized);
    const approvals = [...checkpoint.approvals, ...checkpoint.staged];
    // The checkpoint past a gate and the gate's ApprovalRecord are one write
    // (FR-028): a refused write leaves neither, and the decision stays to be
    // re-read on resume.
    const persisted = await checkpoint.runStore.saveCheckpoint(checkpoint.lease, fence, { checkpoint: serialized, approvals });
    // JobLike has no Result channel. Throw only to abort the kernel; the
    // executor reads `checkpointFailure` and restores the typed host error.
    if (!persisted.ok) failCheckpoint(checkpoint, persisted.error, "failed to persist checkpoint");
    checkpoint.envelope = nextEnvelope;
    checkpoint.approvals = approvals;
    checkpoint.staged = [];
  },
  async updateProgress(): Promise<void> {
    // No-op: run progress is surfaced via RunStatus, not a 0–100 percent.
  },
  async appendEvent(event: unknown): Promise<void> {
    // HITL runs carry no per-transition event journal (ADR-0060
    // Consequences). The one event recorded is a consumed decision: its
    // ApprovalRecord is staged for the checkpoint the kernel writes next. Any
    // other event leaves the staged records alone, so a record and the
    // checkpoint past its gate are written together whatever events the
    // kernel appends in between.
    const nodeId = consumedGateOf(event);
    if (nodeId === null) return;
    const decision = checkpoint.delivered.deliveredAt(nodeId);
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
