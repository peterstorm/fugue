/** HITL ports (ADR-0060): each has a Redis/BullMQ production adapter and an in-memory fake. */

import type {
  DagId,
  RunId,
  NodeId,
  HumanReviewOutcome,
  FrameworkError,
  JobLike,
  DagPhase,
  DagMachineContextPersisted,
  ReviewWindowMs,
} from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { AwaitingReauthorizationStatus, RecordVersion, Reestablished } from "../domain/delegated-custody-contract.js";
import type { BoundAuthority, EntraObjectId } from "../domain/run-authority-contract.js";
import type { BotTokenUnavailable } from "@fuguejs/teams-bot";
import type { TeamsApprover } from "../domain/auth.js";
import type {
  CheckpointEnvelope,
  HitlDecision,
  QueuedRunRecord,
  ResolvePendingResult,
  RunMetadata,
  RunNotification,
  RunRecord,
  ReviewOpening,
} from "./types.js";
import type { SuspendedStatus, WorkerStatusUpdate } from "./run-status.js";

const RUN_LEASE: unique symbol = Symbol("RunLease");
const RUN_EXECUTION_FENCE: unique symbol = Symbol("RunExecutionFence");

/**
 * Capability proving which queue worker owns a run's live Redis lease. The
 * owner token is deliberately absent from the value: only the authority's
 * WeakMap recovers it, so an aborted holder cannot reissue its authority and a
 * forged shape is never recognized.
 */
export type RunLease = Readonly<{
  runId: RunId;
  /** Aborted once ownership is lost or cannot be verified: the holder may write nothing more. */
  signal: AbortSignal;
  /**
   * Aborted when the host is stopping and the holder should hand the run over
   * (ADR-0134). The lease is still owned and renewed, so what the running step
   * produces is saved.
   */
  handover: AbortSignal;
  [RUN_LEASE]: true;
}>;

export type RunLeaseIssuer = Readonly<{
  issue: (runId: RunId, ownerToken: string, signal: AbortSignal, handover: AbortSignal) => RunLease;
}>;

export type RunLeaseVerifier = Readonly<{
  ownerToken: (lease: RunLease) => string | null;
}>;

/** Issuance and verification capabilities backed by one private proof registry. */
export type RunLeaseAuthority = Readonly<{
  issuer: RunLeaseIssuer;
  verifier: RunLeaseVerifier;
}>;

/** Opaque, run-bound capability authorizing checkpoint commits for one slice. */
export type RunExecutionFence = Readonly<{
  runId: RunId;
  [RUN_EXECUTION_FENCE]: true;
}>;

export type RunExecutionFenceAuthority = Readonly<{
  issue: (runId: RunId, token: string) => RunExecutionFence;
  token: (fence: RunExecutionFence) => string | null;
}>;

export const createRunExecutionFenceAuthority = (): RunExecutionFenceAuthority => {
  const tokens = new WeakMap<object, string>();
  return Object.freeze({
    issue: (runId, token) => {
      if (token.length === 0) throw new RangeError("RunExecutionFence token must be non-empty");
      const fence: RunExecutionFence = Object.freeze({
        runId,
        [RUN_EXECUTION_FENCE]: true as const,
      });
      tokens.set(fence, token);
      return fence;
    },
    token: (fence) => tokens.get(fence) ?? null,
  });
};

/** One lease authority per host composition: queue code gets only `issuer`, stores only `verifier`. */
export const createRunLeaseAuthority = (): RunLeaseAuthority => {
  const owners = new WeakMap<object, string>();
  const issue: RunLeaseIssuer["issue"] = (runId, ownerToken, signal, handover) => {
    if (ownerToken.length === 0) {
      throw new RangeError("RunLease owner token must be non-empty");
    }
    const lease: RunLease = Object.freeze({
      runId,
      signal,
      handover,
      [RUN_LEASE]: true as const,
    });
    owners.set(lease, ownerToken);
    return lease;
  };
  return Object.freeze({
    issuer: Object.freeze({ issue }),
    verifier: Object.freeze({
      ownerToken: (lease: RunLease) =>
        lease.signal.aborted ? null : owners.get(lease) ?? null,
    }),
  });
};

export type RunCreationOutcome =
  | { readonly kind: "created" }
  | { readonly kind: "publication-uncertain" };

/**
 * Durable persistence for runs. The checkpoint is updated on every transition,
 * so a worker crash resumes from the last persisted state; the store keeps it
 * as opaque bytes and the run-store job parses it back.
 */
export interface RunStorePort {
  /**
   * Create a fresh run record and join the active index. Publication uncertainty
   * is an accepted outcome, never an Err: Redis may have committed it with the
   * acknowledgement lost, and reconciliation must still discover that run.
   */
  create(record: QueuedRunRecord): Promise<Result<RunCreationOutcome, HostError>>;
  get(runId: RunId): Promise<Result<RunRecord | null, HostError>>;
  /** Metadata without coupling status reads to checkpoint availability. */
  getMetadata(runId: RunId): Promise<Result<RunMetadata | null, HostError>>;
  /**
   * Withdraw a non-terminal run: status `cancelled`, removed from the active
   * index, and never overwritten by a concurrent worker write. A terminal run
   * is answered, never rewritten; cancelling an already-cancelled run is
   * idempotent.
   */
  cancel(runId: RunId): Promise<Result<RunCancelOutcome, HostError>>;
  /** Begin one deadline-bounded execution generation under the live run lease. */
  beginExecution(
    lease: RunLease,
    timeoutMs: number,
  ): Promise<Result<RunExecutionFence, HostError>>;
  /** Checkpoint and approvals in one guarded write, only while lease and fence are live; a refused write records neither. */
  saveCheckpoint(
    lease: RunLease,
    fence: RunExecutionFence,
    envelope: CheckpointEnvelope,
  ): Promise<Result<void, HostError>>;
  /**
   * Update the status only while `lease` is owned and only as LC-2 accepts it
   * (else `internal-invariant-violated`, nothing written). A terminal status
   * also leaves the per-tenant active-run index (ADR-0074).
   */
  setStatus(lease: RunLease, status: WorkerStatusUpdate): Promise<Result<void, HostError>>;
  /**
   * Count this tenant's non-terminal runs, the `maxQueuedRuns` axis (ADR-0074),
   * from the active-run index SET via `sMembers` (the per-tenant ACL denies
   * `scan`, ADR-0067). Missing or terminal members are pruned; members that
   * cannot be classified or pruned are counted, to avoid under-admission.
   */
  countActiveRuns(): Promise<Result<number, HostError>>;
  /**
   * Every recoverable non-terminal run id, for wakeup reconciliation, corrupt
   * metadata included so it is reported; checkpoint-only remnants are omitted.
   * Stale or terminal members are self-healed.
   */
  listActiveRunIds(): Promise<Result<readonly RunId[], HostError>>;
  /** The run's metadata and the version the re-authorization commit is guarded on (AD-13). */
  getRunVersioned(runId: RunId): Promise<Result<VersionedRun | undefined, HostError>>;
  /**
   * The fenced re-authorization commit (AD-13, INV-7), unleased: the record
   * `reauthorized` with its TTL refreshed and the re-established custody, in
   * one write guarded on `version`, or neither. A re-established authority of
   * another run or run deadline (INV-8) is an Err, nothing written.
   */
  markReauthorized(version: RecordVersion, reestablished: Reestablished): Promise<Result<ReauthorizationMark, HostError>>;
}

/**
 * Every answer but `marked` wrote nothing. `not-current`: the version read is
 * no longer the record, or was not awaiting. `window-closed`: under one second
 * of custody was left at the commit's own clock read (IN-13).
 */
export type ReauthorizationMark = "marked" | "not-current" | "window-closed";

export type VersionedRun = { readonly record: RunMetadata; readonly version: RecordVersion };

/** What `RunStorePort.cancel` did with the record. */
export type RunCancelOutcome =
  | { readonly kind: "cancelled"; readonly record: RunMetadata }
  | { readonly kind: "already-cancelled"; readonly record: RunMetadata }
  | { readonly kind: "already-ended"; readonly record: RunMetadata };

/**
 * The wake-up trigger. Intentionally non-idempotent (no `jobId` dedup) so a
 * resume re-enqueue is never silently dropped; single-flight comes from the
 * worker's Redis lock around `processRun` (`adapters/run-queue.ts`). The queue
 * carries only the id.
 */
export interface RunQueuePort {
  enqueue(runId: RunId, opts?: { readonly delayMs?: number }): Promise<Result<void, HostError>>;
  /** Whether a worker of any host holds the run's lease now. A worker that died holds it until it expires. */
  isHeld(runId: RunId): Promise<Result<boolean, HostError>>;
}

/** The bot's app got no token; `reason` holds no credential and none of the endpoint's text. */
export type { BotTokenUnavailable } from "@fuguejs/teams-bot";

/** Why nobody could say whether a clicker is an approver; none carries a token or the directory's text. */
export type ApproverUnchecked =
  | BotTokenUnavailable
  | { readonly kind: "directory-timeout" }
  | { readonly kind: "directory-unreachable"; readonly cause: string }
  | { readonly kind: "directory-refused"; readonly status: number; readonly code?: string }
  | { readonly kind: "directory-unreadable" };

/**
 * The approver a Teams clicker is, or `undefined` for a person who approves for
 * no team. An Err is neither: nothing may be decided on it. Never rejects.
 */
export type FindTeamsApprover = (clicker: EntraObjectId) => Promise<Result<TeamsApprover | undefined, ApproverUnchecked>>;

/** A gate and the decision recorded at it. */
export type DecidedGate = { readonly runId: RunId; readonly nodeId: NodeId; readonly decision: HitlDecision };

/** Delivers a run's review request, re-authorization notice (AD-13) or failure notice (ADR-0131) to its owner team. */
export interface HumanReviewNotifierPort {
  notify(notification: RunNotification): Promise<Result<void, HostError>>;
  /**
   * Shows a recorded decision where its review was delivered. Best effort: the
   * transport logs its own failures. Left out by a transport that cannot change
   * what it sent.
   */
  showDecision?(decided: DecidedGate): Promise<void>;
  /** Shows that a review closed undecided (ADR-0137), as `showDecision` shows a decision. */
  showExpired?(gate: Omit<DecidedGate, "decision">): Promise<void>;
  /** Shows that a review was withdrawn by cancelling its run (#237), as `showExpired` does. */
  showCancelled?(gate: Omit<DecidedGate, "decision">): Promise<void>;
}

/**
 * A gate's durable notification-delivery state: a failed first delivery stays
 * retriable while a delivered review is deduplicated across re-parks.
 */
export type PendingReview = { readonly kind: "notification-required" | "notified"; readonly opening: ReviewOpening };

export interface DecisionStorePort {
  preparePending(runId: RunId, nodeId: NodeId): Promise<Result<PendingReview, HostError>>;
  /** Atomically mark the matching pending marker notified after delivery succeeds. */
  markNotified(runId: RunId, nodeId: NodeId, opening: ReviewOpening): Promise<Result<boolean, HostError>>;
  /**
   * First writer wins: the whole decision in one conditional create guarded on
   * the pending marker (AD-9); `already-resolved` returns the winner as stored.
   * With `opening`, only while the gate is in that opening.
   */
  resolvePending(
    runId: RunId,
    nodeId: NodeId,
    decision: HitlDecision,
    opening?: ReviewOpening,
  ): Promise<Result<ResolvePendingResult, HostError>>;
  /**
   * The opening the gate's pending marker names, or `null` without one: not yet
   * opened, closed, or consumed. A decided gate keeps it until the resumed run
   * consumes the decision. Creates nothing.
   */
  getOpening(runId: RunId, nodeId: NodeId): Promise<Result<ReviewOpening | null, HostError>>;
  /**
   * The reviewer's text stored for this gate in `opening`, or `null` when none
   * was stored for that opening (ADR-0148). Creates nothing. Left out by a
   * store that keeps no reviewer text.
   */
  getReviewText?(runId: RunId, nodeId: NodeId, opening: ReviewOpening): Promise<Result<string | null, HostError>>;
  /**
   * Store the reviewer's text for this gate in `opening`, only while its pending
   * marker still names that opening; called before the notification is sent, so
   * every transport and the review route read the same text even if a later
   * deploy changes the DAG's `show`. Left out by a store that keeps no text.
   */
  putReviewText?(runId: RunId, nodeId: NodeId, opening: ReviewOpening, text: string): Promise<Result<void, HostError>>;
  getDecision(runId: RunId, nodeId: NodeId): Promise<Result<HitlDecision | null, HostError>>;
  clear(runId: RunId, nodeId: NodeId): Promise<Result<void, HostError>>;
  /**
   * Close the gate to new decisions, then say whether one was made before that.
   * Safe to repeat: `decided` keeps the decision for the resume to read.
   */
  close(runId: RunId, nodeId: NodeId): Promise<Result<"decided" | "undecided", HostError>>;
}

/**
 * A settled slice. Host failures before an outcome exists use the enclosing
 * `err` for queue retry; post-transition checkpoint failures are `failed`,
 * since replaying the prior checkpoint could duplicate side effects.
 */
export type RunExecOutcome =
  | { readonly kind: "completed"; readonly output: unknown }
  | SuspendedStatus
  | AwaitingReauthorizationStatus
  | { readonly kind: "failed"; readonly error: FrameworkError }
  /** Stopped at the request's `handover`: the run goes on from its last checkpoint, on another host. */
  | { readonly kind: "handed-over" };

/** What a slice settles a run as; a handed-over run is not settled. */
export type SettledRunOutcome = Exclude<RunExecOutcome, { readonly kind: "handed-over" }>;

export interface RunExecutionJob {
  /** Arm a fresh durable deadline fence before exposing the slice's JobLike. */
  readonly startSlice: (
    timeoutMs: number,
  ) => Promise<Result<JobLike<DagPhase, unknown, DagMachineContextPersisted>, HostError>>;
  readonly checkpointFailure: () => HostError | null;
}

export interface RunExecutionRequest {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly input: unknown;
  /** Bound to the record's own run id (IN-6). */
  readonly authority: BoundAuthority;
  /** Aborted immediately when queue lease ownership can no longer be trusted. */
  readonly signal: AbortSignal;
  /** Aborted when the slice should stop as soon as its running step has returned. */
  readonly handover: AbortSignal;
  readonly job: RunExecutionJob;
  /** Read-only: resolves a gate by reading the recorded decision, never consuming it. */
  readonly onHumanReview: (req: {
    nodeId: NodeId;
    output: unknown;
    prompt: string;
    /** The gate's own deadline (ADR-0144). */
    decideWithinMs?: ReviewWindowMs;
    /** The DAG-declared output-to-text function, when there is one (ADR-0148). */
    show?: (output: unknown) => string;
  }) => Promise<HumanReviewOutcome>;
  /**
   * ADR-0060: called once the post-gate checkpoint is durable, so a crash
   * between reading and persisting re-reads the decision instead of dropping it.
   */
  readonly onDecisionConsumed: (nodeId: NodeId) => Promise<void>;
}

/** Bridges the HITL service to the framework runtime and host NodeContext. */
export interface RunExecutorPort {
  /** The serialized checkpoint a fresh run starts from; Errs if the DAG is unknown or invalid. */
  seedCheckpoint(dagId: DagId, input: unknown): Promise<Result<string, HostError>>;
  /** Never throws: permanent failures (a DAG removed after acceptance included) are the `failed` outcome. */
  run(req: RunExecutionRequest): Promise<Result<RunExecOutcome, HostError>>;
}
