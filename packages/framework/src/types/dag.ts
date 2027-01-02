import type { BaseNodeContext, Capability, NodeDef } from "./node.js";
import type { EvalJudgeNodeDef } from "./eval-judge.js";
import type { z } from "zod";
import type { FrameworkError } from "./errors.js";
import type { Result } from "./result.js";
import { asWidthFrom, type WidthFrom, type MaxWidth } from "./map-width.js";
import type { FanScheduling } from "./fan-scheduling.js";
import type { SideEffectProfile } from "./side-effects.js";
import type { DagId, NodeId, DagInputId } from "./ids.js";
import type { Confidence, ConfidenceBucket } from "./confidence.js";
import { resourceName, type ResourceName } from "./witness.js";

const AUTHORED_COLLECT_GATHER: unique symbol = Symbol("fugue.authored-collect-gather");

export type AuthoredCollectGather = Readonly<{
  readonly kind: "collect";
  readonly field: string;
  readonly [AUTHORED_COLLECT_GATHER]: true;
}>;

export type AuthoredCollectBinding = Readonly<{
  readonly outputSchema: unknown;
  readonly childOutputSchema: unknown;
  readonly reduce: unknown;
}>;

const authoredCollectBindings = new WeakMap<AuthoredCollectGather, AuthoredCollectBinding>();

/** Internal issuer for truthful collect metadata; intentionally absent from the public barrel. */
export const authoredCollectGather = (
  field: string,
  binding: AuthoredCollectBinding,
): AuthoredCollectGather => {
  const gather = Object.freeze({
    kind: "collect" as const,
    field,
    [AUTHORED_COLLECT_GATHER]: true as const,
  });
  authoredCollectBindings.set(gather, Object.freeze({ ...binding }));
  return gather;
};

/** Prove both the token's complete shape and its exact constructor-issued binding. */
export const isAuthoredCollectGather = (
  value: unknown,
  binding: AuthoredCollectBinding,
): value is AuthoredCollectGather => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Readonly<Record<PropertyKey, unknown>>;
  if (candidate[AUTHORED_COLLECT_GATHER] !== true || candidate.kind !== "collect" ||
      typeof candidate.field !== "string" || asWidthFrom(candidate.field) === undefined) {
    return false;
  }
  const issued = authoredCollectBindings.get(value as AuthoredCollectGather);
  return issued !== undefined &&
    issued.outputSchema === binding.outputSchema &&
    issued.childOutputSchema === binding.childOutputSchema &&
    issued.reduce === binding.reduce;
};

declare const __mapFanResource: unique symbol;
type MapFanResource = ResourceName & { readonly [__mapFanResource]: true };

/** One canonical side-effect resource for durable mapped-fan completions. */
export const MAP_FAN_RESOURCE = resourceName("checkpoint:fan") as MapFanResource;

/** Runtime-owned fan body; author configuration is captured once, not closed over. */
export type MapNodeDef<I = unknown, ChildOut = unknown, O = unknown> =
  Omit<NodeDef<I, O>, "kind" | "run" | "requires" | "isSource" | "sideEffects" | "confidence"> & Readonly<{
    kind: "map";
    /** A map consumes upstream input and can never be a source root. */
    isSource?: false;
    requires: readonly ["checkpointer"];
    /** Fan completion persistence is the map's fixed side-effect policy. */
    sideEffects: Readonly<{
      kind: "writes";
      resource: MapFanResource;
      safeToRepeat: string;
      idempotencyKey?: never;
      extractConditionedOn?: never;
      extractNewWitness?: never;
    }>;
    confidence: Readonly<{ readonly mode: "none" }>;
    mapping: Readonly<{
      child: DagDef;
      childOutputSchema: z.ZodType<ChildOut>;
      widthFrom: WidthFrom;
      maxWidth: MaxWidth;
      /**
       * Authored, defaulted child concurrency and estimator (AD-8), always a
       * `parseFanScheduling` result. Excluded from the fingerprint, so
       * retuning a fan never invalidates its saved children (FR-051).
       */
      scheduling: FanScheduling;
      /** Present only when the runtime issued the closed collect reducer/schema pair. */
      authoredGather?: AuthoredCollectGather;
      reduce: (results: readonly ChildOut[]) => Result<O, FrameworkError>;
    }>;
  }>;

/**
 * A node whose capabilities and side effects its type does not say. One written
 * inline sees what the type can promise: nullable capabilities and a key that
 * may be `undefined`. `run` is a method, so its parameters compare both ways and
 * a node that needs more than that still fits.
 */
type AnyEffectNodeDef<I, O, E extends FrameworkError, R extends readonly Capability[], S extends SideEffectProfile<I, O>> =
  Omit<NodeDef<I, O, E, R, S>, "run"> & {
    run(input: I, ctx: BaseNodeContext & { readonly idempotencyKey?: string | undefined }): Promise<Result<O, E>>;
  };

/** Ordinary nodes stay callable; only a map needs runtime-owned child dispatch. */
export type DagNodeDef<
  I = unknown, O = unknown, E extends FrameworkError = FrameworkError,
  R extends readonly Capability[] = readonly [],
> = AnyEffectNodeDef<I, O, E, R, SideEffectProfile<I, O>> | MapNodeDef<I, any, O>; // heterogeneous child-output erasure

// Mutually dependent DAG definition/inference types live together to avoid a
// type-only module cycle. These helpers are deliberately absent from the barrel.
export type NodesRecord = {
  readonly [id: string]: DagNodeDef<any, any, any, readonly Capability[]>;
};
export type OutputOf<N> = N extends { readonly outputSchema: z.ZodType<infer O> } ? O : unknown;
export type OutputsByNodeId<Nodes extends NodesRecord> = {
  readonly [K in keyof Nodes & string]: OutputOf<Nodes[K]>;
};
export type ConsistentNodes<Nodes extends NodesRecord> = {
  readonly [K in keyof Nodes]: Nodes[K]["id"] extends NodeId
    ? Nodes[K]
    : string extends Nodes[K]["id"]
      ? Nodes[K]
      : Nodes[K] extends { readonly id: K }
        ? Nodes[K]
        : { readonly __error: `nodes['${K & string}'].id must equal '${K & string}'` };
};

/**
 * Predicate over a node's output, labelled for evidence recording. When the
 * upstream confidence is below `minConfidence`, `check` is never called and
 * the outcome is `below-min-confidence`.
 */
export interface Predicate<T> {
  readonly label: string;
  /** Bump when check logic changes. Included in DAG fingerprint for resume safety. */
  readonly version: number;
  readonly check: (value: T, confidence: Confidence | null) => boolean;
  readonly minConfidence?: ConfidenceBucket;
}

/** The result of evaluating a predicate, recorded in `RouteEvidence`. */
export type PredicateResult = {
  readonly predicateLabel: string;
  readonly predicateVersion: number;
  readonly evaluatedConfidence: Confidence | null;
} & (
  | { readonly outcome: "matched" }
  | { readonly outcome: "not-matched" }
  | { readonly outcome: "below-min-confidence" }
  | { readonly outcome: "threw"; readonly message: string }
);


/**
 * Runtime edge shape, always tagged by `kind`. `when` is `Predicate<unknown>`
 * because the DAG is heterogeneous; `defineDag` type-checks it at authoring.
 */
export type EdgeDef =
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "unconditional" }
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "conditional"; readonly when: Predicate<unknown> }
  | { readonly from: NodeId; readonly to: NodeId; readonly kind: "default" };

export const isUnconditionalEdge = (
  e: EdgeDef,
): e is { readonly from: NodeId; readonly to: NodeId; readonly kind: "unconditional" } =>
  e.kind === "unconditional";

export const isConditionalEdge = (
  e: EdgeDef,
): e is { readonly from: NodeId; readonly to: NodeId; readonly kind: "conditional"; readonly when: Predicate<unknown> } =>
  e.kind === "conditional";

export const isDefaultEdge = (
  e: EdgeDef,
): e is { readonly from: NodeId; readonly to: NodeId; readonly kind: "default" } =>
  e.kind === "default";

/** Raw edge input; `kind` may be omitted on unconditional and conditional edges. */
export type EdgeDefRawInput =
  | { readonly from: string; readonly to: string }
  | { readonly from: string; readonly to: string; readonly kind: "unconditional" }
  | { readonly from: string; readonly to: string; readonly when: Predicate<unknown> }
  | { readonly from: string; readonly to: string; readonly kind: "conditional"; readonly when: Predicate<unknown> }
  | { readonly from: string; readonly to: string; readonly kind: "default" };

// DagDefInput: `nodes` is keyed by id so `defineDag<const Nodes>` constrains
// edge endpoints and `outputNodeId` to known nodes at edit time.

/**
 * Authoring edge: each conditional edge's `when` is typed against its `from`
 * node's output. `DAG_INPUT` is admissible only as the `from` of an
 * unconditional edge.
 */
export type EdgeDefInput<
  Ids extends string,
  OutputsByNodeId extends { readonly [K in Ids]: unknown } = { readonly [K in Ids]: unknown },
> =
  | { readonly from: Ids | DagInputId; readonly to: Ids }
  | {
      readonly [F in Ids]: {
        readonly from: F;
        readonly to: Ids;
        readonly when: Predicate<OutputsByNodeId[F]>;
      };
    }[Ids]
  | { readonly from: Ids; readonly to: Ids; readonly kind: "default" };

export interface DagDefInput<Nodes extends NodesRecord = NodesRecord> {
  readonly id: string;
  readonly nodes: Nodes & ConsistentNodes<Nodes>;
  readonly edges: readonly EdgeDefInput<keyof Nodes & string, OutputsByNodeId<Nodes>>[];
  /** Explicit output node. If omitted, falls back to the last active node walking back through waves. */
  readonly outputNodeId?: keyof Nodes & string | undefined;
  /** Eval-judge nodes — run after output node completes, mark trace ERROR on failure. */
  readonly evalJudges?: readonly EvalJudgeNodeDef[] | undefined;
  /** Per-node retry limits — overrides `defaultRetryLimit` for a specific node. */
  readonly retryLimits?: { readonly [K in keyof Nodes]?: number } | undefined;
  /** Retry limit for nodes without a `retryLimits` entry. Defaults to `0` (no retries). */
  readonly defaultRetryLimit?: number | undefined;
  /** Authoring metadata: nodes whose conditional edges exhaust their classifier's enum values. */
  readonly exhaustiveRouters?: Readonly<Record<string, readonly string[]>> | undefined;
}

// DagDef: a validated DagDefInput in array shape, branded so only
// `validateDagShape` issues it (derivations must re-enter that parser).

declare const __dagValidated: unique symbol;

/** The closed set of DAG shapes; `DagProvenance` and the CLI's shape types derive from it. */
export const DAG_SHAPES = ["linear", "fan-out", "diamond", "router", "sources"] as const;

/** Which shape helper produced a `DagDef`; absent for raw `defineDag`. */
export type DagProvenance = (typeof DAG_SHAPES)[number];

export interface DagDef {
  readonly id: DagId;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- validated DAGs erase heterogeneous input/output/error generics at this runtime seam
  readonly nodes: readonly DagNodeDef<any, any, any, readonly Capability[]>[];
  readonly edges: readonly EdgeDef[];
  readonly outputNodeId?: NodeId;
  readonly evalJudges?: readonly EvalJudgeNodeDef[];
  readonly retryLimits?: Readonly<Record<string, number>>;
  readonly defaultRetryLimit?: number;
  /** Exhaustive router nodes: each key is a node id and each value is its classifier enum values. */
  readonly exhaustiveRouters?: Readonly<Record<string, readonly string[]>>;
  /** The shape helper that built this DAG, if any. Absent ⇒ raw `defineDag`. */
  readonly provenance?: DagProvenance;
  /** Brand — present only on values that have passed `validateDagShape`. */
  readonly [__dagValidated]: true;
}

