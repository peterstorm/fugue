import type { z } from "zod";
import type { Result } from "./result.js";
import type { FrameworkError } from "./errors.js";
import type { Observer } from "./observer.js";
import type { LlmClient } from "./llm.js";
import type { Tracer } from "./tracer.js";
import type { RunId, NodeId, DagId } from "./ids.js";
import type { ContentFilter } from "./content-filter.js";
import type { SideEffectProfile, UnkeyedSideEffects } from "./side-effects.js";
import type { Confidence } from "./confidence.js";
import type { HttpCapability } from "./http-capability.js";
import type { ClockCapability } from "./clock.js";
import type { NonEmptyString } from "./non-empty-string.js";
import type { ReviewWindowMs } from "./review-window.js";
import type { BudgetCapability } from "./budget-capability.js";
import type { MappedChildScope } from "./mapped-child-scope.js";
import type { LlmSettings } from "./llm-behaviour.js";

export type { Tracer };
export type { HttpCapability } from "./http-capability.js";
export type { ClockCapability } from "./clock.js";

/**
 * Confidence extraction mode for a node. Every node declares how (or whether)
 * it produces a confidence signal. The framework never coerces a bare number
 * into a confidence value.
 *
 * - `{ mode: "none" }` — node does not produce confidence (explicitly opting out).
 * - `{ mode: "value"; extract }` — node produces confidence; `extract` is called
 *   on the node's output after successful execution.
 */
export type ConfidenceMode<O> =
  | { readonly mode: "none" }
  | { readonly mode: "value"; readonly extract: (output: O) => Confidence };

export type NodeKind = "fetch" | "transform" | "llm" | "guardrail" | "eval-judge" | "map";

/** Retry configuration for a single node. */
export interface NodeRetryConfig {
  /**
   * Backoff delays in ms for successive attempts. Defaults to [1000, 2000, 4000].
   * Non-empty: `validateDagShape` also rejects `[]` from untyped inputs.
   */
  readonly backoffMs?: readonly [number, ...number[]];
  /** Jitter ratio (0–1) multiplied by the backoff delay and added randomly. Defaults to 0.2. */
  readonly jitterRatio?: number;
}

/**
 * Human-review gate configuration for a node.
 *
 * Setting this field on any node routes the run through the durable
 * state-machine runtime — the call to `runDag` MUST also supply
 * `RunOptions.onHumanReview`, otherwise it returns a validation error.
 */
export interface NodeHumanReviewConfig {
  /** Prompt shown to the reviewer; build it with `withHumanReview`, `nonEmptyString` or `asNonEmptyString`. */
  readonly prompt: NonEmptyString;
  /**
   * How long the review can be decided; then the run ends as `review-expired`
   * (ADR-0144). The host enforces it and has a limit of its own: the shorter one
   * counts. Unset: the host's.
   */
  readonly decideWithinMs?: ReviewWindowMs;
  /**
   * What the reviewer reads instead of the output's JSON (ADR-0148): a pure
   * function of this node's output, run once when the gate parks and stored
   * with that review. Absent: the output is shown as JSON. A throw or a
   * non-string falls back to JSON; the host cuts text past the card limit.
   */
  readonly show?: (output: unknown) => string;
  /**
   * Top-level output fields an `approve-with-edit` may not change. A reviewer
   * can edit everything else; an edit touching one of these is refused as a
   * validation failure.
   */
  readonly readOnlyFields?: readonly string[];
}

export interface PromptAccess {
  readonly get: (name: string) => string | null;
}

export interface Logger {
  readonly warn: (msg: string) => void;
  readonly error: (msg: string) => void;
}

/** Cache lookup result; the tag separates a miss from a hit whose value is `null`. */
export type CacheLookup =
  | { readonly hit: true; readonly value: unknown }
  | { readonly hit: false };

/** Cache adapter for ephemeral LLM response caching. */
export interface ContextCacheAdapter {
  readonly get: (key: string) => Promise<CacheLookup>;
  /**
   * `ttlSec` overrides the adapter's configured expiry for this call. Framework
   * code omits it so the host's per-DAG TTL applies.
   */
  readonly set: (
    key: string,
    value: unknown,
    ttlSec?: number,
  ) => Promise<Result<void, FrameworkError>>;
}

/**
 * A caller's own sink for every node output, with no replay reader, unlike the
 * framework's `Checkpointer` (ADR-0075). The host wires none (ADR-0126). `scope`
 * addresses a mapped child; absent means the root address (FR-F1-008).
 */
export interface CheckpointWriter {
  readonly write: (
    runId: RunId,
    nodeId: NodeId,
    value: unknown,
    scope?: MappedChildScope,
  ) => Promise<void>;
}

// Capability-typed NodeContext. Capabilities are what the framework cannot
// default to a no-op (LLM clients, caches, prompt registries); logger, tracer
// and observer always get no-op defaults. A node's `requires` narrows its
// `ctx` fields to non-null, and the runtime fails the run with
// `missing-capability` before any node runs when the wired ctx lacks one.
// The registry is extensible by module augmentation (ADR-0051).

/**
 * Extensible capability registry; the built-ins are the base set. To add a
 * custom capability:
 *
 * ```ts
 * declare module "@fuguejs/framework" {
 *   interface CapabilityRegistry {
 *     db: PgCapability;
 *   }
 * }
 * ```
 *
 * After augmentation, `requires: ["db"]` becomes valid and `ctx.db` is typed
 * as `PgCapability` (non-null) in the node's `run` function.
 */
export interface CapabilityRegistry {
  readonly llm: LlmClient;
  readonly cache: ContextCacheAdapter;
  readonly prompts: PromptAccess;
  readonly judgeLlm: LlmClient;
  readonly http: HttpCapability;
  readonly clock: ClockCapability;
  readonly budget: BudgetCapability;
}

/**
 * The capability names a node can require: the registry's keys minus the
 * reserved infrastructure keys, so `requires: ["logger"]` fails to compile at
 * the consumer's use site (see `RESERVED_NON_CAPABILITY_KEYS`).
 */
export type Capability = Exclude<keyof CapabilityRegistry & string, ReservedNonCapabilityKey>;

/**
 * The built-in capability keys: exactly the capability fields of
 * `BaseNodeContext`, as opposed to custom ones spread onto the context
 * (ADR-0051). Completeness is asserted by `_BuiltinKeysComplete`.
 */
export const BUILTIN_CAPABILITY_KEYS = [
  "llm",
  "cache",
  "prompts",
  "judgeLlm",
  "http",
  "clock",
  "budget",
] as const satisfies readonly Capability[];

export type BuiltinCapabilityKey = (typeof BUILTIN_CAPABILITY_KEYS)[number];

/** Metadata for one capability, emitted by `fugue capabilities`. */
export interface CapabilityInfo {
  readonly description: string;
  readonly clientType: string;
  /** Where this capability surfaces in authoring (factory or field). */
  readonly reference: string;
}

/** Catalogue metadata for the built-in capabilities, one entry per `BUILTIN_CAPABILITY_KEYS` key. */
export const BUILTIN_CAPABILITY_INFO = {
  llm: {
    description:
      "Structured and tool-use LLM calls (sendStructured, tool loops). Wired from the host's SharedInfra.",
    clientType: "LlmClient",
    reference: "createLlmNode / createLlmWithToolsNode",
  },
  cache: {
    description:
      "Context/result cache backend for memoizing node output across runs.",
    clientType: "ContextCacheAdapter",
    reference: "computeCacheKey on createLlmNode",
  },
  prompts: {
    description:
      "Prompt-template registry; resolves a node's promptName to template text at run time.",
    clientType: "PromptAccess",
    reference: "promptName on createLlmNode",
  },
  judgeLlm: {
    description:
      "Distinct LLM capability binding for eval-judge nodes; it still shares the run's spend admission, budget, and ledger with generation.",
    clientType: "LlmClient",
    reference: "createEvalJudgeNode (DagDef.evalJudges)",
  },
  http: {
    description:
      "Schema-validated HTTP client returning Result<T, FrameworkError>. Handle-backed via createHttpCapability; every workflow does HTTP, so it ships in the base set.",
    clientType: "HttpCapability",
    reference: "createFetchNode with requires: ['http']",
  },
  clock: {
    description:
      "Injectable wall-clock source (now(): Date). Wired to the system clock in production and a fixed instant in tests, so any time-dependent node is deterministic without monkey-patching globals.",
    clientType: "ClockCapability",
    reference: "any node factory (createFetchNode/createSourceNode/createTransformNode) with requires: ['clock']",
  },
  budget: {
    description:
      "Read-only settled spend and admission-safe projected headroom for the run. Reads can affect retry-time decisions, so tests should inject a fixed budget capability.",
    clientType: "BudgetCapability",
    reference: "any node factory with requires: ['budget']",
  },
} as const satisfies Record<BuiltinCapabilityKey, CapabilityInfo>;

/**
 * The runtime NodeContext. Capability fields are nullable here;
 * `TypedNodeContext<R>` narrows the declared ones. Custom capabilities are
 * dynamic properties, typed only through `TypedNodeContext<R>`.
 */
export interface BaseNodeContext {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly logger: Logger;
  readonly tracer: Tracer;
  readonly observer: Observer;
  readonly cache: ContextCacheAdapter | null;
  readonly checkpointWriter?: CheckpointWriter | null;
  readonly llm: LlmClient | null;
  readonly prompts: PromptAccess | null;
  readonly judgeLlm: LlmClient | null;
  readonly http: HttpCapability | null;
  readonly clock: ClockCapability | null;
  readonly budget: BudgetCapability | null;
  /**
   * Runtime-owned observer timestamp seam. `runNodeShared` replaces this for
   * each invocation from `RunOptions.now`; built-in nodes use it for sub-spans.
   * Distinct from the node-visible `clock` capability, which models domain time.
   */
  readonly eventTimestamp?: () => Date;
  readonly signal?: AbortSignal;
  /**
   * Filter applied to content (prompts, inputs/outputs, thinking) before it
   * enters trace spans; absent means content is fully redacted. See
   * `piiScrubber` and `IDENTITY_FILTER`.
   */
  readonly contentFilter?: ContentFilter | null;
  /**
   * Keeps the idempotency keys of callers that share a DAG apart; the host sets
   * the tenant. It must be the same when a run resumes. Inside a map, the
   * item's context carries the item's place too, so a DAG that the item runs
   * with that context has its own keys as well.
   */
  readonly idempotencyNamespace?: string;
  /** The node this context was given to; the runtime sets it. It is part of the idempotency key of each tool the node runs. */
  readonly nodeId?: NodeId;
}

// `BUILTIN_CAPABILITY_KEYS` equals the capability-named fields of
// `BaseNodeContext` (not the registry, so consumer augmentation cannot break
// it); otherwise `makeNodeContext` would treat a built-in as custom.
type _Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false;
type _StaticAssert<T extends true> = T;
export type _BuiltinKeysComplete = _StaticAssert<
  _Equal<BuiltinCapabilityKey, Extract<keyof BaseNodeContext, Capability>>
>;

/**
 * Context fields that are not capabilities. A capability augmented
 * under one of these names is never spread by `makeNodeContext` (it would
 * clobber infrastructure), so `validateCapabilities` treats it as missing,
 * fail-closed, for code that bypasses the `Capability` type.
 */
export const RESERVED_NON_CAPABILITY_KEYS = [
  "runId",
  "dagId",
  "nodeId",
  "logger",
  "tracer",
  "observer",
  "checkpointWriter",
  "eventTimestamp",
  "signal",
  "contentFilter",
  "idempotencyNamespace",
  "idempotencyKey",
] as const satisfies readonly (keyof BaseNodeContext | "idempotencyKey")[];

type ReservedNonCapabilityKey = (typeof RESERVED_NON_CAPABILITY_KEYS)[number];

/** The runtime-facing NodeContext shape (capability fields nullable). */
export type NodeContext = BaseNodeContext;

/** The context a node's `run` sees: its declared `requires` narrowed to non-null. */
export type TypedNodeContext<R extends readonly Capability[]> =
  Omit<BaseNodeContext, R[number]> & {
    readonly [K in R[number]]: CapabilityRegistry[K];
  };

/**
 * The context a node with side effects `S` sees: `idempotencyKey` is there
 * exactly when `S` declares one, and possibly `undefined` when `S` is too wide
 * to tell.
 */
export type EffectNodeContext<R extends readonly Capability[], S extends SideEffectProfile<never, never>> =
  TypedNodeContext<R> &
    ([S] extends [{ readonly idempotencyKey?: never }]
      ? unknown
      : {
          /**
           * The declared key, scoped to the tenant, DAG, node and map item. The
           * same on every retry and resume; pass it to the system that deduplicates.
           */
          readonly idempotencyKey: [S] extends [{ readonly idempotencyKey: unknown }] ? string : string | undefined;
        });

/**
 * A `NodeContext` witnessed by `validateCapabilities`, so the capability-erasure
 * cast in `runNodeShared` operates on a checked value.
 */
declare const __capabilitiesValidated: unique symbol;
export type ValidatedNodeContext = NodeContext & {
  readonly [__capabilitiesValidated]: true;
};

/** Internal: only `validateCapabilities` calls this, after its checks pass. */
export const brandAsValidatedNodeContext = (
  ctx: NodeContext,
): ValidatedNodeContext => ctx as ValidatedNodeContext;

/** What a node declares about its LLM call: the settings, which are known, and the prompt, which may not be. */
export interface LlmDeclaration {
  /** A function, because a schema's `z.lazy` parts may not exist yet when the node is created. */
  readonly settings: () => LlmSettings;
  /**
   * Hash of the prompt sources, or `null` when they cannot be resolved.
   * `prompts` is `null` when there is no registry; a throwing registry may throw through.
   */
  readonly promptHash: (prompts: PromptAccess | null) => string | null;
}

/** A node definition. */
export interface NodeDef<
  I = unknown,
  O = unknown,
  E extends FrameworkError = FrameworkError,
  R extends readonly Capability[] = readonly [],
  S extends SideEffectProfile<I, O> = UnkeyedSideEffects<I, O>,
> {
  readonly id: NodeId;
  readonly kind: Exclude<NodeKind, "map">;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  /**
   * Marks a source node, a root that produces from the context alone. A node
   * has zero incoming edges exactly when it is a source (`defineDag` enforces
   * both directions). Set by `createSourceNode`.
   */
  readonly isSource?: boolean;
  /** Capabilities this node requires; each appears non-null on `run`'s `ctx`. Use `[] as const` for none. */
  readonly requires: R;
  readonly run: (input: I, ctx: EffectNodeContext<R, S>) => Promise<Result<O, E>>;
  /**
   * Side-effect profile (`none`, `reads`, `writes`, `external-call`), used for
   * freshness witnesses and routing safety. Every kind but `none` names its
   * logical `resource` (e.g. `"postgres:orders"`). An effect also declares an
   * `idempotencyKey` or why it is `safeToRepeat`.
   */
  readonly sideEffects: S;
  /** How this node produces a confidence signal for routing (see `ConfidenceMode`). */
  readonly confidence: ConfidenceMode<O>;
  /**
   * When set, the DAG pauses after this node completes and awaits a human
   * response. Routing to the state-machine path is driven by this field.
   */
  readonly humanReview?: NodeHumanReviewConfig;
  /**
   * How long to wait between attempts. How many attempts comes from
   * `DagDef.retryLimits` / `DagDef.defaultRetryLimit`, not from here.
   */
  readonly retry?: NodeRetryConfig;
  /**
   * What this node sends a model, for the resume check (ADR-0116). The LLM
   * factories set it; a hand-written node that calls a model without it has its
   * model and prompt changes go unnoticed.
   */
  readonly llmBehaviour?: LlmDeclaration;
}

/**
 * Input to `makeNodeContext`; omitted `logger`/`tracer`/`observer` get no-op
 * defaults. Custom capabilities go in `capabilities`; built-ins may go there
 * or in their top-level fields.
 */
export type NodeContextInit = {
  readonly runId: string | RunId;
  readonly dagId: string | DagId;
  readonly logger?: Logger | undefined;
  readonly tracer?: Tracer | undefined;
  readonly observer?: Observer | undefined;
  readonly cache?: ContextCacheAdapter | null | undefined;
  readonly checkpointWriter?: CheckpointWriter | null | undefined;
  readonly llm?: LlmClient | null | undefined;
  readonly prompts?: PromptAccess | null | undefined;
  readonly judgeLlm?: LlmClient | null | undefined;
  readonly http?: HttpCapability | null | undefined;
  readonly clock?: ClockCapability | null | undefined;
  readonly budget?: BudgetCapability | null | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly contentFilter?: ContentFilter | null | undefined;
  readonly idempotencyNamespace?: string | undefined;
  readonly capabilities?: Partial<{ readonly [K in Capability]: CapabilityRegistry[K] | null }> | undefined;
};
