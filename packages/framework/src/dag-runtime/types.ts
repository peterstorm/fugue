// DAG runtime types
// DagPhase, DagEvent, DagMachineContext, HumanAction

import type { DagDef, EdgeDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import type { Decision } from "./routing.js";
import type { IncomingSources } from "./topology.js";
import type { NodeId } from "../types/ids.js";
import { nodeId } from "../types/ids.js";
import type { Witness, FreshnessExecutionEpoch } from "../types/witness.js";
import type { NonEmptyString } from "../types/non-empty-string.js";
import type { Capability } from "../types/node.js";

/**
 * Sentinel node id used by the executor/runner when an ERROR event arrives
 * that cannot be attributed to a specific node. Validated via `nodeId()`
 * so it satisfies the `NodeId` type with proper regex enforcement.
 */
export const EXECUTOR_NODE_ID: NodeId = nodeId("__executor__");

// ---------------------------------------------------------------------------
// HumanAction — the payload a reviewer sends back
// ---------------------------------------------------------------------------

export type HumanAction =
  | { readonly kind: "approve"; readonly actor?: string }
  | { readonly kind: "approve-with-edit"; readonly newOutput: unknown; readonly actor?: string }
  | { readonly kind: "reject"; readonly reason: string; readonly actor?: string }
  | { readonly kind: "reroute"; readonly targetNodeId: NodeId; readonly reason?: string; readonly actor?: string };

/**
 * What an `onHumanReview` hook returns (ADR-0060). Either a settled decision
 * (`HumanAction`) that resolves the gate, or `{ kind: "pending" }` — "no
 * decision yet, suspend this run". `pending` is deliberately NOT a `HumanAction`
 * so the exhaustive resolution layer (`handleHumanResponse`) stays closed over
 * genuine decisions; the suspend path is a separate, earlier branch. A hook
 * returning `pending` is expected to have already recorded the pending review
 * and emitted its notification (e.g. posted a Teams card) before returning.
 */
export type HumanReviewOutcome = HumanAction | { readonly kind: "pending" };

// ---------------------------------------------------------------------------
// DagPhase — state of the DAG machine
// ---------------------------------------------------------------------------

/**
 * The state a run carries while parked at a human gate. Shared VERBATIM by the
 * three phases that mean "paused at node `nodeId` for a human": `awaiting-human`
 * (in-process wait), `suspended` (durably parked, ADR-0060), and `retrying-hook`
 * (which adds retry bookkeeping on top of it). Extracted into one interface so
 * the "identical gate payload" invariant is enforced by the compiler — a field
 * added here propagates to every gate phase and to the `transition` branches
 * that project one phase onto another — instead of being kept in sync by hand
 * across four hand-written copies.
 */
export interface HumanGatePayload {
  readonly nodeId: NodeId;
  /** The gated node's already-produced output — what is under review. */
  readonly output: unknown;
  /** The review prompt shown to the human. */
  readonly prompt: NonEmptyString;
  /** Remaining review queue: node ids to review after the current one (ascending order). */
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
       * Durably-parked human gate (ADR-0060). Reached when the `onHumanReview`
       * hook returns `{ kind: "pending" }` — no decision yet. Carries the
       * IDENTICAL `HumanGatePayload` to `awaiting-human`: on resume the executor
       * treats it exactly like `awaiting-human` (re-dispatches the hook), so a
       * resumed run either proceeds (decision now present) or re-parks (still
       * `pending`).
       *
       * NOT terminal and NOT failed — the kernel checkpoints it (durability) and
       * `isHalted` breaks the run loop so the worker is freed while parked.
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
       * The `onHumanReview` hook threw. The gate payload (output, prompt,
       * pendingReviews, wave) is preserved across retries; the hook is retried up
       * to the node's retry budget (shared with node retries). FR-084:
       * hook-crash retry semantics.
       */
      readonly kind: "retrying-hook";
      /** Hook retry attempt (1-based). */
      readonly attempt: number;
      /** Delay before next hook call. Executor applies jitter. */
      readonly nextDelayMs: number;
    })
  | {
      /**
       * Parked at `nodeId` on a caller-classified failure (the park seam,
       * AD-13, ADR 0096): every failed node of wave `wave` satisfied the run's
       * `parkOn`. A durable halt like `suspended`, never terminal: a resume
       * re-runs the wave as `retrying` does (no delay), so only the parked
       * node(s) and unfinished siblings run again. The retry budget is untouched.
       */
      readonly kind: "parked";
      readonly wave: number;
      readonly nodeId: NodeId;
      readonly error: FrameworkError;
      /**
       * Which consecutive park of this wave this is (1-based): entering
       * `parked` from `running`/`retrying` starts at 1, and a resume that
       * re-parks increments it. It keeps each park episode's state distinct,
       * so a re-park is a new transition (with its own event dedup key) and
       * not a replay of the previous resume's identical re-park.
       */
      readonly episode: number;
    }
  | { readonly kind: "succeeded"; readonly output: unknown }
  | { readonly kind: "failed"; readonly error: FrameworkError };

/**
 * Runtime-enumerable set of every `DagPhase` discriminant. The single source of
 * truth a deserialization boundary uses to validate a checkpoint's `state.kind`
 * BEFORE it drives an exhaustive `match` (a corrupt/unknown kind otherwise
 * surfaces as a raw NonExhaustiveError instead of a clean handled error).
 *
 * Derived from a `Record<DagPhase["kind"], true>` so the compiler keeps it in
 * lockstep with the union in BOTH directions: adding a `DagPhase` kind without
 * listing it here — or listing a kind that is not a `DagPhase` — is a compile
 * error. The set can never silently drift from the type.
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

/** Type guard: is `k` a known `DagPhase` discriminant? */
export const isDagPhaseKind = (k: unknown): k is DagPhase["kind"] =>
  typeof k === "string" && DAG_PHASE_KINDS.has(k);

// ---------------------------------------------------------------------------
// DagEvent — events the executor/external world can deliver to the machine
// ---------------------------------------------------------------------------

/**
 * What a failed wave carries, whether it fails (`node-failed`) or parks
 * (`node-parked`); `waveFailureEvent` builds both from one payload.
 */
type WaveFailurePayload = {
  /** The primary failure. */
  readonly nodeId: NodeId;
  readonly error: FrameworkError;
  /** Outputs from sibling nodes that completed successfully in the same wave before this failure. */
  readonly partialOutputs?: ReadonlyMap<NodeId, unknown>;
  /** Additional node ids that also failed concurrently in the same wave: co-failed siblings of `nodeId`. */
  readonly coFailedNodeIds?: ReadonlyArray<NodeId>;
};

export type DagEvent =
  | { readonly type: "start" }
  | {
      readonly type: "wave-done";
      readonly wave: number;
      readonly outputs: ReadonlyMap<NodeId, unknown>;
      /**
       * Per-source-node routing decision computed once by `executeWave` after the
       * wave completes. Computed once per wave to avoid re-evaluating
       * predicates twice — the executor already evaluates them for
       * observer-event emission. Only nodes whose out-edges carry at least
       * one conditional/default edge appear here; unconditional-only sources
       * are omitted (no decision was needed).
       *
       * Mandatory (ADR-0029): the pure transition layer never evaluates
       * predicates — all routing is decided by the executor and carried here.
       */
      readonly routingDecisions: ReadonlyMap<NodeId, Decision>;
      /**
       * Per-node extracted confidence. Populated by the executor’s routing
       * phase so the pure transition layer can pass upstream confidence to
       * `decideRoute` on fallback paths without calling closures.
       */
      readonly confidenceValues?: ReadonlyMap<NodeId, import("../types/confidence.js").Confidence | null>;
      /** Latest captured read witness per resource, folded into durable run state. */
      readonly priorWitnesses?: ReadonlyMap<string, Witness>;
      /** Nodes whose post-wave freshness bookkeeping is durably complete. */
      readonly freshnessCompletedNodeIds?: ReadonlySet<NodeId>;
    }
  | (WaveFailurePayload & {
      /**
       * The transition persists `partialOutputs` into `ctx.outputs`, so a retry
       * does not re-run the succeeded siblings, and `handleNodeFailed`
       * pre-increments the `coFailedNodeIds`' retry counters, preventing
       * off-by-one retry accounting when multiple nodes fail together.
       */
      readonly type: "node-failed";
      /**
       * Updated witness projection when failure occurred after freshness
       * emission began. Absent for dispatch/hook failures that captured none.
       */
      readonly priorWitnesses?: ReadonlyMap<string, Witness>;
      /**
       * Updated durable completion proof when failure occurred after freshness
       * emission began. Absent for dispatch/hook failures.
       */
      readonly freshnessCompletedNodeIds?: ReadonlySet<NodeId>;
    })
  | (WaveFailurePayload & {
      /**
       * Every failed node of the wave satisfied the run's `parkOn` (ADR 0096):
       * park the run at `nodeId`, the first failure in wave order, instead of
       * failing it. Emitted only by the executor's one consultation of
       * `parkOn`; the transition stays pure. Siblings that completed in the
       * same wave ride in `partialOutputs` so a resume does not re-run them.
       *
       * `coFailedNodeIds` are the wave's other parked nodes, kept for the
       * event log only: the reducer does not read them (a park leaves the
       * retry budget untouched), and they re-run on resume because they have
       * no stored output.
       */
      readonly type: "node-parked";
    })
  | {
      readonly type: "human-responded";
      readonly nodeId: NodeId;
      readonly action: Exclude<HumanAction, { kind: "reroute" }>;
    }
  | {
      readonly type: "human-responded";
      readonly nodeId: NodeId;
      readonly action: Extract<HumanAction, { kind: "reroute" }>;
      /**
       * Precomputed active-node set for reroute actions. The executor computes
       * the reseeded active set (re-evaluating predicates for prior waves) and
       * carries it here so the pure transition layer never calls predicate
       * closures. Required for the reroute variant; the type system prevents
       * the executor from ever emitting a reroute event without it.
       */
      readonly rerouteActiveSet: ReadonlySet<NodeId>;
    }
  | {
      /**
       * The `onHumanReview` hook returned `{ kind: "pending" }` (ADR-0060): no
       * decision yet, park the run. Drives `awaiting-human → suspended` (and
       * `suspended → suspended` on a resume that re-parks). All payload the
       * suspend needs is already in the current `awaiting-human`/`suspended`
       * phase, so this event only carries the node id for the guard.
       */
      readonly type: "human-suspend";
      readonly nodeId: NodeId;
    }
  | { readonly type: "abort"; readonly reason: string }
  | { readonly type: "executor-error"; readonly retriable: boolean; readonly error: string };

// ---------------------------------------------------------------------------
// Context slice types — focused sub-records of DagMachineContextPersisted.
//
// Each slice groups fields by concern so transition helpers can declare narrow
// dependencies. `DagMachineContextPersisted` extends all slices, so callers
// reading `ctx.waves`, `ctx.retries`, etc. see no shape difference.
//
// Benefits:
//   - Transition helpers declare which slice they need → narrower test fixtures
//   - New features add to a sub-record; unrelated consumers don't see the field
//   - The slice names document what each transition helper depends on
// ---------------------------------------------------------------------------

/** Closure-free edge representation carried by durable machine contexts. */
export type PersistedEdgeDef =
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "unconditional" }
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "conditional" }
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "default" };

/** Topology facts computed once at compile time. Immutable after construction. */
export interface DagTopology {
  readonly waves: readonly (readonly NodeId[])[];
  readonly edges: readonly PersistedEdgeDef[];
  /**
   * Closure-free unconditional adjacency. Maps each node to the targets of its
   * unconditional out-edges. Used by `expandActive` and `seedInitialActiveSet`
   * in the transition layer for forward-reachability walks without evaluating
   * predicate closures. Computed once at compile time.
   */
  readonly unconditionalAdj: ReadonlyMap<NodeId, readonly NodeId[]>;
  /** Explicit output node. If omitted, falls back to last active node. */
  readonly outputNodeId: NodeId | undefined;
}

/** Per-node retry configuration and accumulated attempt state. */
export interface DagRetryState {
  readonly retries: ReadonlyMap<NodeId, number>;
  /**
   * Per-node retry configuration (plain data, serializable). Populated at
   * compile time from `NodeDef.retry`. Used by `retry-policy.ts` so the
   * pure transition layer never reaches into live `NodeDef` objects.
   */
  readonly retryConfigs: ReadonlyMap<NodeId, { readonly backoffMs: readonly number[]; readonly jitterRatio: number }>;
  readonly defaultRetryLimit: number | undefined;
  readonly retryLimits: Readonly<Record<string, number>> | undefined;
}

/** Human-review gate configuration (plain data, no closures). */
export interface DagHumanGateConfig {
  /** Node IDs that declare human review (data only — no closures). */
  readonly humanReviewNodeIds: ReadonlySet<NodeId>;
  /** Human review prompts by node ID (plain data, extracted at compile time). */
  readonly humanReviewPrompts: ReadonlyMap<NodeId, NonEmptyString>;
}

/** Routing/active-set state that evolves per wave. */
export interface DagRoutingState {
  /**
   * Subset of node ids that should still run. Seeded at compile time to every
   * node forward-reachable from wave 0 along unconditional edges; expanded as
   * conditional/default edges fire after each wave.
   */
  readonly activeNodeIds: ReadonlySet<NodeId>;
  /**
   * Per-node extracted confidence values. Populated by the executor at wave
   * completion time so the pure transition layer can read precomputed
   * confidence without calling closure-based `confidence.extract()`.
   */
  readonly confidenceByNode: ReadonlyMap<NodeId, import("../types/confidence.js").Confidence | null>;
}

// ---------------------------------------------------------------------------
// DagMachineContextPersisted — the plain-data subset safe for serialization.
// Does NOT contain closures (run functions, Zod schemas, predicate functions).
// `DagMachineContext` extends this with live DAG-derived fields.
//
// The pure transition layer operates on this type directly — no intermediate
// type exists. See ADR-0029 for the rationale.
//
// Composed from focused slice types (DagTopology, DagRetryState,
// DagHumanGateConfig, DagRoutingState) plus per-run state (outputs, initialInput).
// ---------------------------------------------------------------------------

export interface DagMachineContextPersisted extends DagTopology, DagRetryState, DagHumanGateConfig, DagRoutingState {
  readonly outputs: ReadonlyMap<NodeId, unknown>;
  readonly initialInput: unknown;
  /** Latest captured read witness per resource; durable across HITL suspension. */
  readonly priorWitnesses: ReadonlyMap<string, Witness>;
  /**
   * Nodes whose post-wave freshness bookkeeping completed. This proof is
   * distinct from `outputs`: an output can be checkpointed before its witness
   * is emitted, while completed bookkeeping must survive worker replacement.
   */
  readonly freshnessCompletedNodeIds: ReadonlySet<NodeId>;
  /**
   * Logical execution generation stamped onto freshness writes. Stable across
   * bookkeeping retries; incremented before replacement work after a reroute.
   */
  readonly freshnessExecutionEpoch: FreshnessExecutionEpoch;
}

// ---------------------------------------------------------------------------
// DagMachineContext — full runtime context with live DAG-derived fields.
// Used by the executor (imperative shell) which needs `nodeById` for `run()`
// and `outgoingByNode` for predicate evaluation and reroute computation.
//
// SERIALIZATION BOUNDARY:
//   - `DagMachineContextPersisted` (the base) is JSON-safe and gets written to
//     the JobLike via `toJson`/`fromJson` (which handles Map/Set encoding).
//   - `DagMachineContext` (this interface) adds live fields (closures, Zod
//     schemas, predicate functions) that CANNOT survive serialization.
//   - `wrapDagJobLike` in `persistence.ts` bridges the two: on write it
//     strips the live fields; on read it re-injects them from the compiled DAG.
//   - Callers MUST NOT pass `DagMachineContext` to `toJson` directly — use the
//     wrapped job, which narrows to `DagMachineContextPersisted` automatically.
//
// The pure transition layer operates on `DagMachineContextPersisted` directly.
// `DagMachineContext` adds closure-carrying fields that cannot survive
// serialization: the live DAG (with `run` functions), the outgoing adjacency
// (with predicate closures), and the node lookup map.
// ---------------------------------------------------------------------------

export interface DagMachineContext extends DagMachineContextPersisted {
  /** Live edges retain conditional predicate closures; persisted edges do not. */
  readonly edges: readonly EdgeDef[];
  readonly dag: DagDef;
  /**
   * Precomputed adjacency: `nodeId → out-edges` (includes predicate closures).
   * Built once at compile time. Used by the executor for routing-decision
   * computation and reroute active-set reseeding.
   */
  readonly outgoingByNode: ReadonlyMap<NodeId, readonly EdgeDef[]>;
  /**
   * Precomputed `{ required, optional }` source partition per node, derived
   * from the edges at compile time. Used by `runNodeShared` to assemble `nodeInput`
   * without consulting any author-supplied `deps` field (which no longer
   * exists — edges are the single source of truth, see ADR 0017).
   */
  readonly incomingByNode: ReadonlyMap<NodeId, IncomingSources>;
  /**
   * Precomputed node-id → NodeDef lookup. Built once at compile time so
   * the executor can do O(1) lookups for `node.run()` dispatch.
   */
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
