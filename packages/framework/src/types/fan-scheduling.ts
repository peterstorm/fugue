// fan-scheduling — the vocabulary of a concurrent `map` fan: the concurrency
// brands (INV-3: minted only here), authored scheduling defaults (AD-8, AD-5),
// the `FanRefusal` record (AD-6), and the persisted refusal seed (AD-9, AD-11).
// Pure; no I/O.
//
// A leaf with respect to `errors.ts`, which embeds `FanRefusal`: an edge back
// would close an import cycle. So the parsers return `FanSchedulingRejection`
// (a structural subtype of `FrameworkError`), and `IndexedError` /
// `FanFailureCauses` are generic over the failure type.

import { match } from "ts-pattern";
import { z } from "zod";
import type { Ceiling, CeilingKind, CallsCeiling, TokensCeiling, UsdCeiling } from "./budget.js";
import type { NodeId } from "./ids.js";
import type { MapIndex } from "./map-index.js";
import { err, ok, type Result } from "./result.js";
import { safeDiagnosticRender } from "./safe-error.js";
import { microUsd, type MicroUsd } from "./spend.js";


declare const __childConcurrencyBrand: unique symbol;
declare const __fanConcurrencyCapBrand: unique symbol;

/**
 * The author-declared maximum number of a fan's children in flight at once: a
 * positive safe integer. Authored on the map node, defaulting to 1 (FR-001).
 * Named distinctly from the run-level `MAX_GLOBAL_CONCURRENCY` /
 * `DEFAULT_DAG_CONCURRENCY` (FR-035).
 */
export type ChildConcurrency = number & { readonly [__childConcurrencyBrand]: void };

/**
 * The host operator's ceiling on any fan's child concurrency: a positive safe
 * integer, host-wide (not per tenant), defaulting to
 * {@link DEFAULT_FAN_CONCURRENCY_CAP} (FR-030). Effective concurrency is
 * `min(ChildConcurrency, FanConcurrencyCap)` (FR-002).
 */
export type FanConcurrencyCap = number & { readonly [__fanConcurrencyCapBrand]: void };

// `typeof` first: reject before any comparison coerces a forged value.
const isPositiveSafeInteger = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0;

const positiveSafeIntegerExpected = (raw: unknown): string =>
  `expected a positive safe integer, got ${safeDiagnosticRender(raw)}`;

/** Throwing gateway to {@link ChildConcurrency}, for definition-time literals. */
export const childConcurrency = (raw: number): ChildConcurrency => {
  if (!isPositiveSafeInteger(raw)) {
    throw new Error(`childConcurrency: ${positiveSafeIntegerExpected(raw)}`);
  }
  return raw as ChildConcurrency;
};

/** Throwing gateway to {@link FanConcurrencyCap}; host configuration validates first (FR-032). */
export const fanConcurrencyCap = (raw: number): FanConcurrencyCap => {
  if (!isPositiveSafeInteger(raw)) {
    throw new Error(`fanConcurrencyCap: ${positiveSafeIntegerExpected(raw)}`);
  }
  return raw as FanConcurrencyCap;
};

/** The host maximum fan concurrency when the operator sets none (FR-030). */
export const DEFAULT_FAN_CONCURRENCY_CAP: FanConcurrencyCap = fanConcurrencyCap(8);


/** The closed set of per-child cost estimators an author may choose (FR-046). */
export const FAN_ESTIMATORS = ["largest-seen", "p50", "p90", "p95"] as const;

/**
 * How a fan predicts one more child's spend. A percentile estimator falls back
 * to `largest-seen` until 5 children have been observed (FR-046).
 */
export type FanEstimator = (typeof FAN_ESTIMATORS)[number];

const isFanEstimator = (raw: unknown): raw is FanEstimator =>
  typeof raw === "string" && (FAN_ESTIMATORS as readonly string[]).includes(raw);


/** The authored, defaulted scheduling of one map node, stored on `mapping.scheduling`. */
export type FanScheduling = Readonly<{
  childConcurrency: ChildConcurrency;
  estimator: FanEstimator;
}>;

/** The authored scheduling field a rejection names. */
export type FanSchedulingField = keyof FanScheduling;

/** The `validation` arm of `FrameworkError` these parsers produce (FR-032). */
export type FanSchedulingRejection = Readonly<{
  kind: "validation";
  nodeId: NodeId;
  message: string;
  path: FanSchedulingField;
}>;

const rejection = (
  nodeId: NodeId,
  path: FanSchedulingField,
  expected: string,
): FanSchedulingRejection => ({
  kind: "validation",
  nodeId,
  path,
  message: `map node '${nodeId}': ${path} ${expected}`,
});

/** Result-returning gateway to {@link ChildConcurrency}, for authored/loaded input. */
export const parseChildConcurrency = (
  nodeId: NodeId,
  raw: unknown,
): Result<ChildConcurrency, FanSchedulingRejection> =>
  isPositiveSafeInteger(raw)
    ? ok(raw as ChildConcurrency)
    : err(rejection(nodeId, "childConcurrency", positiveSafeIntegerExpected(raw)));

/** Result-returning gateway to {@link FanEstimator}, for authored/loaded input. */
export const parseFanEstimator = (
  nodeId: NodeId,
  raw: unknown,
): Result<FanEstimator, FanSchedulingRejection> =>
  isFanEstimator(raw)
    ? ok(raw)
    : err(rejection(
        nodeId,
        "estimator",
        `expected one of ${FAN_ESTIMATORS.join(", ")}, got ${safeDiagnosticRender(raw)}`,
      ));

const DEFAULT_CHILD_CONCURRENCY: ChildConcurrency = childConcurrency(1);
const DEFAULT_FAN_ESTIMATOR: FanEstimator = "largest-seen";

/**
 * The single place authored scheduling acquires its defaults (FR-001, FR-046):
 * `childConcurrency` 1, `largest-seen`. A present field must parse; extra
 * fields are ignored. Frozen.
 */
export const parseFanScheduling = (
  nodeId: NodeId,
  authored: Readonly<{ childConcurrency?: unknown; estimator?: unknown }>,
): Result<FanScheduling, FanSchedulingRejection> => {
  const concurrency = authored.childConcurrency === undefined
    ? ok(DEFAULT_CHILD_CONCURRENCY)
    : parseChildConcurrency(nodeId, authored.childConcurrency);
  if (!concurrency.ok) return concurrency;
  const estimator = authored.estimator === undefined
    ? ok(DEFAULT_FAN_ESTIMATOR)
    : parseFanEstimator(nodeId, authored.estimator);
  if (!estimator.ok) return estimator;
  return ok(Object.freeze({ childConcurrency: concurrency.value, estimator: estimator.value }));
};


/**
 * One child's measured spend on every budget axis. `lowerBound` is true when
 * the measurement is known to under-count (true spend may be higher).
 */
export type SpendSample = Readonly<{
  tokens: number;
  calls: number;
  usdMicros: MicroUsd;
  lowerBound: boolean;
}>;

/** The remedy every refusal names (FR-014). */
export const FAN_REFUSAL_HINT =
  "continuing requires a larger budget: redeploy the DAG with a larger budget ceiling, then resume the run";

/** The breached axis paired with the ceiling of that axis. */
type BreachedCeiling = {
  readonly [K in CeilingKind]: Readonly<{ axis: K; ceiling: Extract<Ceiling, { readonly kind: K }> }>;
}[CeilingKind];

/** The measured facts a projection refusal reports, before its axis is derived. */
export type FanRefusalFacts = Readonly<{
  ceiling: Ceiling;
  /** The estimator's per-child figure on the breached axis. */
  perChildEstimate: number;
  /** The estimator actually applied (a percentile may have fallen back). */
  estimatorApplied: FanEstimator;
  effectiveConcurrency: number;
  /** Children completed, including those that finished during the drain (FR-022). */
  completed: number;
  remaining: number;
  /** True spend may be higher than the figures reported. */
  lowerBound: boolean;
}>;

/**
 * A whole-fan projection refusal (FR-014): the fan cannot finish its remaining
 * children inside the breached ceiling. `scopePath` is always empty in D1; it
 * is reserved for nested-fan attribution (D2).
 */
export type FanRefusal = BreachedCeiling & Omit<FanRefusalFacts, "ceiling"> & Readonly<{
  hint: string;
  scopePath: readonly [];
}>;

/** The constructor for a {@link FanRefusal}. */
export const fanRefusal = (facts: FanRefusalFacts): FanRefusal => {
  const { ceiling, ...rest } = facts;
  const breached = match(ceiling)
    .returnType<BreachedCeiling>()
    .with({ kind: "tokens" }, (c) => ({ axis: "tokens", ceiling: c }))
    .with({ kind: "calls" }, (c) => ({ axis: "calls", ceiling: c }))
    .with({ kind: "usd" }, (c) => ({ axis: "usd", ceiling: c }))
    .exhaustive();
  return Object.freeze({ ...rest, ...breached, hint: FAN_REFUSAL_HINT, scopePath: Object.freeze([]) as readonly [] });
};

/** One fan child's failure, located by its index. */
export type IndexedError<Failure> = Readonly<{ index: MapIndex; error: Failure }>;

/**
 * What accompanies the primary (lowest-index) child failure of a fan
 * (AD-6, FR-021, FR-025). "One failure, no refusal" is deliberately absent:
 * that case returns the bare primary error, preserving C=1 error identity.
 */
export type FanFailureCauses<Failure> =
  | Readonly<{ kind: "secondaries"; secondary: readonly [IndexedError<Failure>, ...IndexedError<Failure>[]] }>
  | Readonly<{ kind: "refusal"; refusal: FanRefusal }>
  | Readonly<{
      kind: "secondaries-and-refusal";
      secondary: readonly [IndexedError<Failure>, ...IndexedError<Failure>[]];
      refusal: FanRefusal;
    }>;

/** The seed's wire format version; a reader meeting any other fails closed. */
export const FAN_SEED_VERSION = 1;

/**
 * The checkpoint namespace of a fan's refusal seed (AD-9), stored as
 * `fan-seed@<map>@0@<epoch>` (ADR-0075/0085); disjoint from the `dag` namespace.
 */
export const FAN_SEED_NAMESPACE = "fan-seed";

/**
 * What a refused fan persists for its current execution epoch (FR-026) so a
 * resume can decide deterministically whether to refuse again (AD-11). The
 * fingerprint never sees it (FR-051). `estimate` is authoritative; `samples`
 * is the advisory history a resumed estimator restarts from.
 */
export type FanRefusalSeed = Readonly<{
  version: 1;
  estimator: FanEstimator;
  samples: readonly SpendSample[];
  estimate: SpendSample;
  /** Every budgeted ceiling of the `Remaining` snapshot at the refusal decision. */
  ceilings: readonly Ceiling[];
  refusal: FanRefusal;
}>;

const countSchema = z.number().int().nonnegative();
const microUsdSchema: z.ZodType<MicroUsd, number> = countSchema.transform(microUsd);

const tokensCeilingSchema: z.ZodType<TokensCeiling> = z.strictObject({ kind: z.literal("tokens"), limit: countSchema });
const callsCeilingSchema: z.ZodType<CallsCeiling> = z.strictObject({ kind: z.literal("calls"), limit: countSchema });
const usdCeilingSchema: z.ZodType<UsdCeiling> = z.strictObject({ kind: z.literal("usd"), limit: microUsdSchema });
const ceilingSchema = z.union([tokensCeilingSchema, callsCeilingSchema, usdCeilingSchema]);

const spendSampleSchema = z.strictObject({
  tokens: countSchema,
  calls: countSchema,
  usdMicros: microUsdSchema,
  lowerBound: z.boolean(),
});

const refusalFields = {
  perChildEstimate: countSchema,
  estimatorApplied: z.enum(FAN_ESTIMATORS),
  effectiveConcurrency: z.number().int().positive(),
  completed: countSchema,
  remaining: countSchema,
  lowerBound: z.boolean(),
  hint: z.string().min(1),
  scopePath: z.tuple([]),
};

const refusalSchema = z.discriminatedUnion("axis", [
  z.strictObject({ axis: z.literal("tokens"), ceiling: tokensCeilingSchema, ...refusalFields }),
  z.strictObject({ axis: z.literal("calls"), ceiling: callsCeilingSchema, ...refusalFields }),
  z.strictObject({ axis: z.literal("usd"), ceiling: usdCeilingSchema, ...refusalFields }),
]);

/**
 * The wire schema of a {@link FanRefusalSeed}. Strict, so an unknown writer
 * fails closed. Enforces at most one ceiling per axis and that the refusal's
 * ceiling is one of `ceilings`; `estimator` and `estimatorApplied` may differ
 * (a percentile falls back below 5 children, FR-046).

 */
export const FanRefusalSeedSchema: z.ZodType<FanRefusalSeed> = z
  .strictObject({
    version: z.literal(FAN_SEED_VERSION),
    estimator: z.enum(FAN_ESTIMATORS),
    samples: z.array(spendSampleSchema),
    estimate: spendSampleSchema,
    ceilings: z.array(ceilingSchema),
    refusal: refusalSchema,
  })
  .superRefine((seed, context) => {
    const kinds = seed.ceilings.map((c) => c.kind);
    if (new Set(kinds).size !== kinds.length) {
      context.addIssue({ code: "custom", path: ["ceilings"], message: "at most one ceiling per axis" });
    }
    const { ceiling } = seed.refusal;
    if (!seed.ceilings.some((c) => c.kind === ceiling.kind && c.limit === ceiling.limit)) {
      context.addIssue({ code: "custom", path: ["refusal", "ceiling"], message: "refusal ceiling must be one of the seed's ceilings" });
    }
  });
