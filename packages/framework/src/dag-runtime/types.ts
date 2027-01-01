// DAG runtime types: DagPhase, DagEvent, DagMachineContext, HumanAction.

import type { DagDef, EdgeDef } from "../types/dag.js";
import type { FrameworkError, NonRetriableError } from "../types/errors.js";
import type { Decision } from "./routing.js";
import type { IncomingSources } from "../shared/incoming.js";
import type { NodeId } from "../types/ids.js";
import { nodeId } from "../types/ids.js";
import type { Witness, FreshnessExecutionEpoch } from "../types/witness.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import type { Capability } from "../types/node.js";
import type { Confidence } from "../types/confidence.js";

/** Node id for an ERROR event that cannot be attributed to a specific node. */
export const EXECUTOR_NODE_ID: NodeId = nodeId("__executor__");

export type HumanAction =
  | { readonly kind: "approve"; readonly actor?: string }
  | { readonly kind: "approve-with-edit"; readonly newOutput: unknown; readonly actor?: string }
  | { readonly kind: "reject"; readonly reason: string; readonly actor?: string }
  | { readonly kind: "reroute"; readonly targetNodeId: NodeId; readonly reason?: string | undefined; readonly actor?: string };

/**
 * Precomputed routing state after an `approve-with-edit`, calculated by the
 * executor from the live DAG (ADR-0029): the transition layer applies it
 * without evaluating predicates or confidence extractors.
 */
export interface HumanEditRouting {
  /** Active set recomputed through the gate's wave with the edited output. */
  readonly activeNodeIds: ReadonlySet<NodeId>;
  /** Extracted confidence for the edited output; absent when routing was not evaluated. */
  readonly confidence?: Confidence | null | undefined;
}

/**
 * What an `onHumanReview` hook returns (ADR-0060): a settled `HumanAction`, or
 * `{ kind: "pending" }` to suspend the run. `pending` is deliberately not a
 * `HumanAction`, so `handleHumanResponse` stays closed over genuine decisions.
 * A hook returning `pending` has already recorded the review and notified.
 */
export type HumanReviewOutcome = HumanAction | { readonly kind: "pending" };

/**
 * The payload shared by every phase paused at a human gate (`awaiting-human`,
 * `suspended`, `retrying-hook`), so the transitions between them cannot drift.
 */
export interface HumanGatePayload {
  readonly nodeId: NodeId;
  /** The gated node's already-produced output — what is under review. */
  readonly output: unknown;
  readonly prompt: NonEmptyString;
  /** Node ids to review after the current one (ascending order). */
  readonly pendingReviews: readonly NodeId[];
  /** Wave index we paused on. */
  readonly wave: number;
}

export type DagPhase =
  | { readonly kind: "pending" }
  | { readonly kind: "running"; readonly wave: number }
  | (HumanGatePayload & { readonly kind: "awaiting-human" })
  | (HumanGatePayload & {
      /**
       * Durably parked human gate (ADR-0060): the hook returned `pending`. On
       * resume it is treated exactly like `awaiting-human`. Not terminal: the
       * kernel checkpoints it and `isHalted` frees the worker.
       */
      readonly kind: "suspended";
    })
  | {
      readonly kind: "retrying";
      readonly wave: number;
      readonly nodeId: NodeId;
      readonly attempt: number;
      readonly nextDelayMs: number;
    }
  | (HumanGatePayload & {
      /**
       * The `onHumanReview` hook threw (FR-084). The gate payload is preserved and
       * the hook retried within the node's retry budget (shared with node retries).
       */
      readonly kind: "retrying-hook";
      /** 1-based. */
      readonly attempt: number;
      /** Executor applies jitter. */
      readonly nextDelayMs: number;
    })
  | {
      /**
       * Parked on a caller-classified failure (AD-13, ADR 0096): every failed node
       * of `wave` satisfied `parkOn`. A durable halt, never terminal: a resume
       * re-runs the wave like `retrying` (no delay); the retry budget is untouched.
       * `parkOn` itself is the caller's and is not stored: the outcome boundary asks it again.
       */
      readonly kind: "parked";
      readonly wave: number;
      readonly nodeId: NodeId;
      readonly error: NonRetriableError;
    }
  | { readonly kind: "succeeded"; readonly output: unknown }
  | { readonly kind: "failed"; readonly error: FrameworkError };

/**
 * Every `DagPhase` discriminant, for validating a checkpoint's `state.kind`
 * before it drives an exhaustive `match`. The `Record` keeps it in lockstep with
 * the union in both directions.
 */
const DAG_PHASE_KIND_TABLE: Record<DagPhase["kind"], true> = {
  pending: true,
  running: true,
  "awaiting-human": true,
  suspended: true,
  retrying: true,
  "retrying-hook": true,
  parked: true,
  succeeded: true,
  failed: true,
};

export const DAG_PHASE_KINDS: ReadonlySet<string> = new Set(Object.keys(DAG_PHASE_KIND_TABLE));

export const isDagPhaseKind = (k: unknown): k is DagPhase["kind"] =>
  typeof k === "string" && DAG_PHASE_KINDS.has(k);

/** What a failed wave carries, whether it fails (`node-failed`) or parks (`node-parked`). */
type WaveFailurePayload<E extends FrameworkError> = {
  /** The primary failure. */
  readonly nodeId: NodeId;
  readonly error: E;
  /** Outputs of siblings that completed in the same wave before this failure. */
  readonly partialOutputs?: ReadonlyMap<NodeId, unknown> | undefined;
  /** Siblings of `nodeId` that also failed in the same wave. */
  readonly coFailedNodeIds?: ReadonlyArray<NodeId> | undefined;
};

export type DagEvent =
  | { readonly type: "start" }
  | {
      readonly type: "wave-done";
      readonly wave: number;
      readonly outputs: ReadonlyMap<NodeId, unknown>;
      /**
       * Routing decision per source node with a conditional/default out-edge,
       * computed once by the executor. Mandatory (ADR-0029): the pure transition
       * layer never evaluates predicates.
       */
      readonly routingDecisions: ReadonlyMap<NodeId, Decision>;
      /** Extracted confidence, so the transition layer can call `decideRoute` without closures. */
      readonly confidenceValues?: ReadonlyMap<NodeId, import("../types/confidence.js").Confidence | null> | undefined;
      /** Latest captured read witness per resource, folded into durable run state. */
      readonly priorWitnesses?: ReadonlyMap<string, Witness>;
      /** Nodes whose post-wave freshness bookkeeping is durably complete. */
      readonly freshnessCompletedNodeIds?: ReadonlySet<NodeId>;
    }
  | (WaveFailurePayload<FrameworkError> & {
      /**
       * The transition persists `partialOutputs` so a retry skips succeeded
       * siblings, and pre-increments the `coFailedNodeIds`' retry counters.
       */
      readonly type: "node-failed";
      /** The co-failed siblings' errors, so one without retry budget can report its own exhaustion. */
      readonly coFailedFailures?: ReadonlyArray<{ readonly nodeId: NodeId; readonly error: FrameworkError }> | undefined;
      /** Present only when the failure occurred after freshness emission began. */
      readonly priorWitnesses?: ReadonlyMap<string, Witness>;
      /** Present only when the failure occurred after freshness emission began. */
      readonly freshnessCompletedNodeIds?: ReadonlySet<NodeId>;
    })
  | (WaveFailurePayload<NonRetriableError> & {
      /**
       * Every failed node of the wave satisfied `parkOn` (ADR 0096): park at
       * `nodeId`, the first failure in wave order. `coFailedNodeIds` are for the
       * event log only — the reducer ignores them, and they re-run on resume.
       */
      readonly type: "node-parked";
    })
  | {
      readonly type: "human-responded";
      readonly nodeId: NodeId;
      readonly action: Exclude<HumanAction, { kind: "reroute" }>;
      /** Precomputed routing state for `approve-with-edit` (ADR-0029). */
      readonly editRouting?: HumanEditRouting | undefined;
    }
  | {
      readonly type: "human-responded";
      readonly nodeId: NodeId;
      readonly action: Extract<HumanAction, { kind: "reroute" }>;
      /** Reseeded active set, computed by the executor so the transition never calls predicates. */
      readonly rerouteActiveSet: ReadonlySet<NodeId>;
    }
  | {
      /**
       * The hook returned `pending` (ADR-0060): `awaiting-human → suspended` (or
       * `suspended → suspended` on a re-park). The payload is already in the phase.
       */
      readonly type: "human-suspend";
      readonly nodeId: NodeId;
    }
  | { readonly type: "abort"; readonly reason: string }
  | { readonly type: "executor-error"; readonly retriable: boolean; readonly error: string };

// Context slices: focused sub-records of DagMachineContextPersisted, so transition
// helpers can declare narrow dependencies.

/** Closure-free edge representation carried by durable machine contexts. */
export type PersistedEdgeDef =
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "unconditional" }
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "conditional" }
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "default" };

/** Topology facts computed once at compile time. */
export interface DagTopology {
  readonly waves: readonly (readonly NodeId[])[];
  readonly edges: readonly PersistedEdgeDef[];
  /** Closure-free unconditional adjacency, for forward-reachability walks. */
  readonly unconditionalAdj: ReadonlyMap<NodeId, readonly NodeId[]>;
  /** If omitted, falls back to the last active node. */
  readonly outputNodeId: NodeId | undefined;
}

export interface DagRetryState {
  readonly retries: ReadonlyMap<NodeId, number>;
  /** From `NodeDef.retry` at compile time, so the transition layer never reads live `NodeDef`s. */
  readonly retryConfigs: ReadonlyMap<NodeId, { readonly backoffMs: readonly number[]; readonly jitterRatio: number }>;
  readonly defaultRetryLimit: number | undefined;
  readonly retryLimits: Readonly<Record<string, number>> | undefined;
}

export interface DagHumanGateConfig {
  readonly humanReviewNodeIds: ReadonlySet<NodeId>;
  readonly humanReviewPrompts: ReadonlyMap<NodeId, NonEmptyString>;
}

export interface DagRoutingState {
  /**
   * Nodes that should still run: seeded with everything forward-reachable from
   * wave 0 along unconditional edges, expanded as conditional/default edges fire.
   */
  readonly activeNodeIds: ReadonlySet<NodeId>;
  /** Precomputed by the executor, so the transition never calls `confidence.extract()`. */
  readonly confidenceByNode: ReadonlyMap<NodeId, import("../types/confidence.js").Confidence | null>;
}

/**
 * The plain-data, serialization-safe context (no closures). The pure transition
 * layer operates on it directly (ADR-0029).
 */
export interface DagMachineContextPersisted extends DagTopology, DagRetryState, DagHumanGateConfig, DagRoutingState {
  readonly outputs: ReadonlyMap<NodeId, unknown>;
  readonly initialInput: unknown;
  /** Latest captured read witness per resource; durable across HITL suspension. */
  readonly priorWitnesses: ReadonlyMap<string, Witness>;
  /**
   * Nodes whose post-wave freshness bookkeeping completed. Distinct from
   * `outputs`: an output can be checkpointed before its witness is emitted.
   */
  readonly freshnessCompletedNodeIds: ReadonlySet<NodeId>;
  /**
   * Logical execution generation stamped onto freshness writes. Stable across
   * bookkeeping retries; incremented before replacement work after a reroute.
   */
  readonly freshnessExecutionEpoch: FreshnessExecutionEpoch;
  /** Absent or empty when there are none; absent in every checkpoint from before ADR-0143. */
  readonly outdatedOutputs?: OutdatedOutputs;
}

/**
 * The stored outputs whose node has another output schema now, with the hash of
 * the one each was written under. The DAG changed once nothing was left to read
 * them (ADR-0143), and a reroute must not have them read again.
 */
export type OutdatedOutputs = ReadonlyMap<NodeId, string>;

/**
 * The executor's context: the persisted base plus live fields (closures, schemas,
 * predicates) that cannot be serialized. `wrapDagJobLike` (persistence.ts) strips
 * them on write and re-injects them on read; never pass this to `toJson` directly.
 */
export interface DagMachineContext extends DagMachineContextPersisted {
  /** Live edges retain conditional predicate closures; persisted edges do not. */
  readonly edges: readonly EdgeDef[];
  readonly dag: DagDef;
  /** `nodeId → out-edges`, with predicate closures. */
  readonly outgoingByNode: ReadonlyMap<NodeId, readonly EdgeDef[]>;
  /** `{ required, optional }` sources per node, derived from the edges (ADR 0017). */
  readonly incomingByNode: ReadonlyMap<NodeId, IncomingSources>;
  readonly nodeById: ReadonlyMap<
    NodeId,
    import("../types/dag.js").DagNodeDef<
      unknown,
      unknown,
      FrameworkError,
      readonly Capability[]
    >
  >;
}
