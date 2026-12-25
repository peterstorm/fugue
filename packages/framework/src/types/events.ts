import type { SpanKind } from "./span.js";
import type { FrameworkError } from "./errors.js";
import type { RunId, NodeId, DagId } from "./ids.js";
import type { SideEffectProfile } from "./side-effects.js";
import type { Confidence } from "./confidence.js";
import type { Witness, WriteEntry, FreshnessExecutionEpoch } from "./witness.js";
import type { SideEffectKind } from "./side-effects.js";
import type { BehaviourChange } from "./behaviour-change.js";
import type { JsonPatch } from "./json-patch.js";
import type {
  ChildConcurrency,
  FanConcurrencyCap,
  FanEstimator,
  FanRefusal,
} from "./fan-scheduling.js";

export interface RunStartEvent {
  readonly type: "run-start";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly timestamp: Date;
}

export interface NodeStartEvent {
  readonly type: "node-start";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly sideEffects: SideEffectProfile;
  readonly timestamp: Date;
}

export interface NodeEndEvent {
  readonly type: "node-end";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly sideEffects: SideEffectProfile;
  readonly timestamp: Date;
  readonly duration: number;
  readonly output: unknown;
}

export interface NodeSkippedEvent {
  readonly type: "node-skipped";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly timestamp: Date;
  /** A checkpoint hit (`runNodeShared`), or an already-succeeded sibling on a retry pass (`executeWave`). */
  readonly reason: "checkpoint" | "already-completed";
}

export interface NodeErrorEvent {
  readonly type: "node-error";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly sideEffects?: SideEffectProfile | undefined;
  readonly timestamp: Date;
  /** Human-readable summary for display. */
  readonly error: string;
  readonly stack?: string | undefined;
  /** Structured error, so consumers match on `kind` instead of parsing `error`. */
  readonly frameworkError: FrameworkError;
}

export interface SubSpanEvent {
  readonly type: "sub-span";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly parentSpanId: string;
  readonly kind: SpanKind;
  readonly timestamp: Date;
  readonly duration: number;
  readonly attributes: Record<string, unknown>;
}

export interface RunEndEvent {
  readonly type: "run-end";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly timestamp: Date;
  readonly duration: number;
  readonly status: "ok" | "error";
}

/** Evidence colocated with a routing decision, so "why did this route fire?" is answerable from the log. */
export interface RouteEvidence {
  readonly upstreamOutput: unknown;
  readonly upstreamConfidence: Confidence | null;
  readonly predicateResults: ReadonlyArray<import("./dag.js").PredicateResult>;
  readonly decidedAtMs: number;
}

export interface RouteDecidedEvent {
  readonly type: "route-decided";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly fromNodeId: NodeId;
  readonly chosenTargets: readonly NodeId[];
  readonly prunedTargets: readonly NodeId[];
  readonly defaultTaken: boolean;
  readonly evidence: RouteEvidence;
  readonly timestamp: Date;
}

export interface NodePrunedEvent {
  readonly type: "node-pruned";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly reason: "branch-not-taken";
  readonly timestamp: Date;
}

/** Emitted after a `reads` node succeeds, with the witness extracted from its output. */
export interface WitnessCapturedEvent {
  readonly type: "witness-captured";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly witness: Witness;
  readonly capturedAtMs: number;
  readonly timestamp: Date;
}

/** Emitted after a `writes` node succeeds, with the witness it was conditioned on and the new one. */
export interface WriteAttemptedEvent {
  readonly type: "write-attempted";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  /** Durable identity of this logical execution; stable across bookkeeping retries. */
  readonly executionEpoch: FreshnessExecutionEpoch;
  readonly conditionedOn: Witness;
  readonly newWitness: Witness;
  readonly succeededAtMs: number;
  readonly timestamp: Date;
}

/**
 * Emitted when a write's conditioned-on witness was superseded by a
 * conflicting write (possibly from another run). The write still proceeds;
 * the node author decides by routing on this event.
 */
export interface FreshnessViolationEvent {
  readonly type: "freshness-violation";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  /** The violation's resource identity is `conditionedOnWitness.resource`. */
  readonly conditionedOnWitness: Witness;
  /** The write that superseded the conditioned-on witness (same encoding as `FreshnessConflict.conflictingWrite`). */
  readonly conflictingWrite: WriteEntry;
  readonly detectedAtMs: number;
  readonly timestamp: Date;
}

/** The DAG-layer `HumanAction` plus a structural diff for edits and reasons for reroutes. */
export type HumanActionDetailed =
  | { readonly kind: "approve" }
  | {
      readonly kind: "approve-with-edit";
      readonly originalOutput: unknown;
      readonly replacedOutput: unknown;
      readonly diff: JsonPatch;
    }
  | { readonly kind: "reject"; readonly reason: string }
  | { readonly kind: "reroute"; readonly targetNodeId: NodeId; readonly reason?: string };

/**
 * Emitted when a human reviewer responds to an `awaiting-human` gate.
 * `context` makes it self-contained: what the human saw when deciding.
 *
 * @see docs/adr/0026-human-intervention-telemetry.md
 */
export interface HumanInterventionEvent {
  readonly type: "human-intervention";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly action: HumanActionDetailed;
  readonly actor: string;
  readonly elapsedMsSinceAwait: number;
  readonly context: {
    readonly nodeConfidence: Confidence | null;
    /** Kind only — the full `SideEffectProfile` (resource, idempotencyKey) is available on the preceding `NodeStartEvent`. */
    readonly nodeSideEffects: SideEffectKind;
    readonly priorWitnesses: readonly Witness[];
  };
  readonly timestamp: Date;
}

// Fan scheduling events (ADR-0090, FR-060). Outside the FR-004 trace (AD-13),
// so they cannot break C=1 equivalence. Closed but extensible (AD-2): D3 adds
// a `throttle` event and an `adaptiveTarget` field without reshaping any
// variant, so keep field shapes stable and additive. Facts only: no phase
// literals (INV-1; they live in the LC-1 machine file), no error objects
// (INV-2; minted only by the error factories), no brand casts (INV-3; the
// concurrency brands are minted only in `types/fan-scheduling.ts`).

/**
 * Emitted once per fan start: the structured half of the FR-033 clamp
 * (`effective` is `min(authored, cap)`; `clamped` when they differ).
 * `replayed` counts children satisfied from checkpoints; `seeded` means a
 * persisted refusal seed was found (AD-11).
 */
export interface FanStartEvent {
  readonly type: "fan-start";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly width: number;
  readonly replayed: number;
  readonly seeded: boolean;
  readonly authored: ChildConcurrency;
  readonly cap: FanConcurrencyCap;
  readonly effective: number;
  readonly clamped: boolean;
  readonly estimator: FanEstimator;
  readonly timestamp: Date;
}

/**
 * Emitted at each whole-fan projection (FR-060). `estimate` is the per-child
 * figure on `axis`, `lowerBound` its under-counting flag. `estimatorApplied`
 * is what was actually applied (a percentile may fall back).
 * `remainingChildren` includes in-flight slots (AD-4). On `refuse`, `axis` is
 * the first breached axis and `fan-refused` carries the full breach.
 */
export interface FanProjectionEvent {
  readonly type: "fan-projection";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly effectiveConcurrency: number;
  readonly axis: FanRefusal["axis"];
  readonly estimate: number;
  readonly estimatorApplied: FanEstimator;
  readonly remainingChildren: number;
  readonly verdict: "admit" | "refuse";
  readonly lowerBound: boolean;
  readonly timestamp: Date;
}

/**
 * Emitted at the refusal point, self-contained (FR-060, AS-012). `sticky`
 * means replayed from a persisted seed (FR-026, AD-11);
 * `attachedToChildFailure` means reported as a cause of `fan-child-failed`
 * rather than as `fan-budget-refused`.
 */
export interface FanRefusedEvent {
  readonly type: "fan-refused";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly refusal: FanRefusal;
  readonly sticky: boolean;
  readonly attachedToChildFailure: boolean;
  readonly timestamp: Date;
}

/**
 * Emitted once per changed field when a run resumes after its DAG changed in a
 * way that keeps stored outputs valid (a model, prompt or thinking edit). The
 * checkpoint keeps the same list, so the run carries it without an observer.
 *
 * @see docs/adr/0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md
 */
export interface BehaviourChangedEvent extends BehaviourChange {
  readonly type: "behaviour-changed";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly timestamp: Date;
}

export type ObserverEvent =
  | RunStartEvent
  | NodeStartEvent
  | NodeEndEvent
  | NodeSkippedEvent
  | NodeErrorEvent
  | SubSpanEvent
  | RunEndEvent
  | RouteDecidedEvent
  | NodePrunedEvent
  | WitnessCapturedEvent
  | WriteAttemptedEvent
  | FreshnessViolationEvent
  | HumanInterventionEvent
  | FanStartEvent
  | FanProjectionEvent
  | FanRefusedEvent
  | BehaviourChangedEvent;
