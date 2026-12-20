// spend — the framework's single vocabulary for what a run costs. Pure.
//
// Separate from `TokenUsage` (how many tokens crossed the wire) because with
// prompt caching, cache reads and writes bill at different rates
// (`llm/cost.ts`): identical token counts can differ by an order of magnitude
// in money.

import { match } from "ts-pattern";
import { err, ok, type Result } from "./result.js";
import { isObjectLike, readOwnDataProperty, snapshotOwnDataArray } from "./own-data.js";

/**
 * A non-empty list of model names, sorted and deduplicated so `addSpend` is
 * commutative under structural equality.
 */
declare const unpricedModelsBrand: unique symbol;

export type UnpricedModels = readonly [string, ...string[]] & {
  readonly [unpricedModelsBrand]: void;
};

const canonicalModelNames = (models: readonly string[]): UnpricedModels | undefined => {
  const sorted = [...new Set(models)].sort();
  const [head, ...tail] = sorted;
  return head === undefined
    ? undefined
    : ([head, ...tail] as unknown as UnpricedModels);
};

/** Canonical smart constructor. Empty input has no honest unpriced meaning. */
export const unpricedModels = (models: readonly string[]): UnpricedModels | undefined =>
  canonicalModelNames(models);

const UNKNOWN_UNPRICED_MODELS = ["<unknown>"] as unknown as UnpricedModels;

/** Canonical non-empty constructor for one offending model name. */
export const unpricedModel = (model: string): UnpricedModels =>
  canonicalModelNames([model]) ?? UNKNOWN_UNPRICED_MODELS;

/**
 * Integer micro-USD (1e-6 USD), so settlement order cannot introduce float
 * drift. Every operation saturates at `Number.MAX_SAFE_INTEGER`, fail-closed:
 * the maximum reaches every valid USD ceiling.
 */
declare const microUsdBrand: unique symbol;
export type MicroUsd = number & { readonly [microUsdBrand]: void };

const toNonNegativeSafeInteger = (value: number): number => {
  if (Number.isNaN(value) || value <= 0) return 0;
  if (!Number.isFinite(value)) return Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(value));
};

const addSafeIntegers = (a: number, b: number): number =>
  Math.min(Number.MAX_SAFE_INTEGER, a + b);

const multiplySafeIntegers = (value: number, times: number): number => {
  if (value === 0 || times === 0) return 0;
  if (value > Number.MAX_SAFE_INTEGER / times) return Number.MAX_SAFE_INTEGER;
  return value * times;
};

/** Construct a non-negative safe-integer micro-USD amount. */
export const microUsd = (value: number): MicroUsd =>
  toNonNegativeSafeInteger(value) as MicroUsd;

/** Zero, in micro-USD. */
export const NO_MICROS: MicroUsd = microUsd(0);

/**
 * Convert a raw USD float into budget input. `NaN`, zero and negatives read as
 * zero; every positive amount rounds up, so sub-micro-dollar calls still
 * consume budget; overflow saturates.
 */
export const usdToMicros = (usd: number): MicroUsd => {
  if (Number.isNaN(usd) || usd <= 0) return NO_MICROS;
  if (!Number.isFinite(usd)) return microUsd(Number.MAX_SAFE_INTEGER);
  const scaled = usd * 1_000_000;
  return Number.isFinite(scaled)
    ? microUsd(scaled)
    : microUsd(Number.MAX_SAFE_INTEGER);
};

/** Back to a raw USD float. Display only — never a ceiling comparison. */
export const microsToUsd = (micros: MicroUsd): number => micros / 1_000_000;

/**
 * What calls cost. A model can be in use before `PRICE_TABLE` prices it, and
 * zero would make it free (fail-open), so "unknown" is its own member.
 * `unpriced` absorbs under `addSpend`; `knownMicros` keeps the priced portion
 * as a lower bound for the refusal message.
 */
export type PricedSpend =
  | { readonly kind: "priced"; readonly micros: MicroUsd }
  | {
      readonly kind: "unpriced";
      /** Every model seen in this aggregate that had no price-table entry. */
      readonly models: UnpricedModels;
      /** Cost of the PRICED calls in this aggregate — a lower bound on the true total. */
      readonly knownMicros: MicroUsd;
    };

export type UsageKnowledge = "known" | "unknown";

/**
 * What a run has consumed, on three independent axes a budget may limit:
 * tokens moved, calls made, and cost.
 */
export interface SpendInput {
  /**
   * Whether every settled attempt contributed trustworthy token usage.
   * `unknown` is absorbing: known figures remain lower bounds, but token and
   * USD ceilings can no longer be evaluated safely.
   */
  readonly usage: UsageKnowledge;
  /** Every trustworthy reported token, or a lower bound when usage is unknown. */
  readonly tokens: number;
  /** Delegated LLM attempts settled by the run authority, including failures. */
  readonly calls: number;
  readonly usd: PricedSpend;
}

declare const spendBrand: unique symbol;
export type Spend = SpendInput & { readonly [spendBrand]: void };

const normalizePricedSpend = (usd: PricedSpend): PricedSpend =>
  usd.kind === "priced"
    ? { kind: "priced", micros: microUsd(usd.micros) }
    : {
        kind: "unpriced",
        models: canonicalModelNames(usd.models) ?? UNKNOWN_UNPRICED_MODELS,
        knownMicros: microUsd(usd.knownMicros),
      };

/** Smart constructor for trusted domain inputs; every numeric axis is safe. */
export const makeSpend = (input: SpendInput): Spend => ({
  usage: input.usage,
  tokens: toNonNegativeSafeInteger(input.tokens),
  calls: toNonNegativeSafeInteger(input.calls),
  usd: normalizePricedSpend(input.usd),
}) as Spend;

const ownValue = (value: object, key: PropertyKey): Result<unknown, string> => {
  try {
    const read = readOwnDataProperty(value, key);
    return read !== undefined
      ? ok(read.value)
      : err(`Spend.${String(key)} must be an own data property`);
  } catch {
    return err(`Spend.${String(key)} could not be inspected`);
  }
};

const parseSafeInteger = (value: unknown, path: string): Result<number, string> =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? ok(value)
    : err(`${path} must be a non-negative safe integer`);

const parseObject = (
  value: unknown,
  path: string,
): Result<Readonly<Record<PropertyKey, unknown>>, string> => {
  if (!isObjectLike(value)) return err(`${path} must be an object`);
  try {
    // Field reads still go through `ownValue`; the index signature is for typing only.
    return Array.isArray(value)
      ? err(`${path} must be an object`)
      : ok(value as Readonly<Record<PropertyKey, unknown>>);
  } catch {
    return err(`${path} could not be inspected`);
  }
};

const parseModelArray = (value: unknown): Result<readonly string[], string> => {
  const snapshot = snapshotOwnDataArray(value, 1);
  if (!snapshot.ok) {
    return err(
      snapshot.error.kind === "not-dense"
        ? "Spend.usd.models must be a dense own-data array"
        : "Spend.usd.models must be a non-empty string array",
    );
  }
  const models: string[] = [];
  for (const element of snapshot.value) {
    if (typeof element !== "string") {
      return err("Spend.usd.models must be a non-empty string array");
    }
    models.push(element);
  }
  return ok(models);
};

const parseUsage = (read: Result<unknown, string>): Result<UsageKnowledge, string> => {
  if (!read.ok) return read;
  return read.value === "known" || read.value === "unknown"
    ? ok(read.value)
    : err("Spend.usage must be 'known' or 'unknown'");
};

const parseOwnSafeInteger = (read: Result<unknown, string>, path: string): Result<number, string> =>
  read.ok ? parseSafeInteger(read.value, path) : read;

const parsePricedUsd = (usd: Readonly<Record<PropertyKey, unknown>>): Result<PricedSpend, string> => {
  const micros = ownValue(usd, "micros");
  const parsedMicros = parseOwnSafeInteger(micros, "Spend.usd.micros");
  return parsedMicros.ok
    ? ok({ kind: "priced", micros: microUsd(parsedMicros.value) })
    : parsedMicros;
};

const parseUnpricedUsd = (usd: Readonly<Record<PropertyKey, unknown>>): Result<PricedSpend, string> => {
  const models = ownValue(usd, "models");
  const knownMicros = ownValue(usd, "knownMicros");
  if (!models.ok) return models;
  const rawModels = parseModelArray(models.value);
  if (!rawModels.ok) return rawModels;
  const canonical = canonicalModelNames(rawModels.value);
  if (canonical === undefined || canonical.length !== rawModels.value.length ||
      canonical.some((model, index) => model !== rawModels.value[index])) {
    return err("Spend.usd.models must be sorted and deduplicated");
  }
  const parsedMicros = parseOwnSafeInteger(knownMicros, "Spend.usd.knownMicros");
  return parsedMicros.ok
    ? ok({ kind: "unpriced", models: canonical, knownMicros: microUsd(parsedMicros.value) })
    : parsedMicros;
};

// The cost axis: an object tagged `priced` (exact micros) or `unpriced`
// (canonical model names plus the priced lower bound).
const parseUsd = (read: Result<unknown, string>): Result<PricedSpend, string> => {
  if (!read.ok) return read;
  const usdObject = parseObject(read.value, "Spend.usd");
  if (!usdObject.ok) return usdObject;
  const kind = ownValue(usdObject.value, "kind");
  if (!kind.ok) return kind;
  if (kind.value === "priced") return parsePricedUsd(usdObject.value);
  if (kind.value !== "unpriced") return err("Spend.usd.kind is invalid");
  return parseUnpricedUsd(usdObject.value);
};

/** Parse an adapter-supplied value before it enters budget arithmetic. */
export const parseSpend = (value: unknown): Result<Spend, string> => {
  const spend = parseObject(value, "Spend");
  if (!spend.ok) return spend;
  const usage = ownValue(spend.value, "usage");
  const tokens = ownValue(spend.value, "tokens");
  const calls = ownValue(spend.value, "calls");
  const usd = ownValue(spend.value, "usd");

  const parsedUsage = parseUsage(usage);
  if (!parsedUsage.ok) return parsedUsage;
  const parsedTokens = parseOwnSafeInteger(tokens, "Spend.tokens");
  if (!parsedTokens.ok) return parsedTokens;
  const parsedCalls = parseOwnSafeInteger(calls, "Spend.calls");
  if (!parsedCalls.ok) return parsedCalls;
  const parsedUsd = parseUsd(usd);
  if (!parsedUsd.ok) return parsedUsd;

  return ok(makeSpend({
    usage: parsedUsage.value,
    tokens: parsedTokens.value,
    calls: parsedCalls.value,
    usd: parsedUsd.value,
  }));
};

/** The additive identity — a run that has consumed nothing. */
export const NO_SPEND: Spend = Object.freeze(makeSpend({
  usage: "known",
  tokens: 0,
  calls: 0,
  usd: Object.freeze({ kind: "priced", micros: NO_MICROS }),
}));

// The `?? a` is unreachable (the input is non-empty); it carries that to the compiler without a cast.
const unionModels = (a: UnpricedModels, b: UnpricedModels): UnpricedModels =>
  canonicalModelNames([...a, ...b]) ?? a;

/** The known-cost portion: the priced total, or an `unpriced` aggregate's lower bound. */
export const costFloor = (p: PricedSpend): MicroUsd =>
  p.kind === "priced" ? p.micros : p.knownMicros;

/** Append on the cost axis: `unpriced` absorbs, with the union of the offending models. */
const addPriced = (a: PricedSpend, b: PricedSpend): PricedSpend => {
  const micros = microUsd(addSafeIntegers(costFloor(a), costFloor(b)));
  return match([a, b] as const)
    .returnType<PricedSpend>()
    .with([{ kind: "unpriced" }, { kind: "unpriced" }], ([x, y]) => ({
      kind: "unpriced",
      models: unionModels(x.models, y.models),
      knownMicros: micros,
    }))
    .with([{ kind: "unpriced" }, { kind: "priced" }], ([x]) => ({
      kind: "unpriced",
      models: x.models,
      knownMicros: micros,
    }))
    .with([{ kind: "priced" }, { kind: "unpriced" }], ([, y]) => ({
      kind: "unpriced",
      models: y.models,
      knownMicros: micros,
    }))
    .with([{ kind: "priced" }, { kind: "priced" }], () => ({ kind: "priced", micros }))
    .exhaustive();
};

/** Monoid append: associative, commutative, `NO_SPEND` the identity. */
export const addSpend = (a: Spend, b: Spend): Spend => makeSpend({
  usage: a.usage === "unknown" || b.usage === "unknown" ? "unknown" : "known",
  tokens: addSafeIntegers(a.tokens, b.tokens),
  calls: addSafeIntegers(a.calls, b.calls),
  usd: addPriced(a.usd, b.usd),
});

/** A single call whose cost is known. A whole `sendWithTools` loop settles as one call. */
export const pricedCall = (tokens: number, micros: MicroUsd): Spend => makeSpend({
  usage: "known",
  tokens,
  calls: 1,
  usd: { kind: "priced", micros },
});

/** A single call on a model with no price-table entry. */
export const unpricedCall = (tokens: number, model: string): Spend => makeSpend({
  usage: "known",
  tokens,
  calls: 1,
  usd: {
    kind: "unpriced",
    models: unpricedModel(model),
    knownMicros: NO_MICROS,
  },
});

/** One settled attempt whose provider usage cannot be trusted; known figures are lower bounds. */
export const unknownUsageCall = (usd: PricedSpend): Spend => makeSpend({
  usage: "unknown",
  tokens: 0,
  calls: 1,
  usd,
});

/**
 * `n` copies of one call's spend: the projection for `n` in-flight calls.
 * `n <= 0` is a priced `NO_SPEND`, so nothing in flight never projects an
 * unevaluable cost.
 */
export const scaleSpend = (s: Spend, n: number): Spend => {
  const times = toNonNegativeSafeInteger(n);
  if (times === 0) return NO_SPEND;
  return makeSpend({
    usage: s.usage,
    tokens: multiplySafeIntegers(s.tokens, times),
    calls: multiplySafeIntegers(s.calls, times),
    usd:
      s.usd.kind === "priced"
        ? { kind: "priced", micros: microUsd(multiplySafeIntegers(s.usd.micros, times)) }
        : {
            kind: "unpriced",
            models: s.usd.models,
            knownMicros: microUsd(multiplySafeIntegers(s.usd.knownMicros, times)),
          },
  });
};

/** Per-axis maximum: the learned per-call estimate. `unpriced` wins on the cost axis. */

export const maxSpend = (a: Spend, b: Spend): Spend => makeSpend({
  usage: a.usage === "unknown" || b.usage === "unknown" ? "unknown" : "known",
  tokens: Math.max(a.tokens, b.tokens),
  calls: Math.max(a.calls, b.calls),
  usd: match([a.usd, b.usd] as const)
    .returnType<PricedSpend>()
    .with([{ kind: "priced" }, { kind: "priced" }], ([x, y]) => ({
      kind: "priced",
      micros: microUsd(Math.max(x.micros, y.micros)),
    }))
    .with([{ kind: "unpriced" }, { kind: "unpriced" }], ([x, y]) => ({
      kind: "unpriced",
      models: unionModels(x.models, y.models),
      knownMicros: microUsd(Math.max(x.knownMicros, y.knownMicros)),
    }))
    .with([{ kind: "unpriced" }, { kind: "priced" }], ([x, y]) => ({
      kind: "unpriced",
      models: x.models,
      knownMicros: microUsd(Math.max(x.knownMicros, y.micros)),
    }))
    .with([{ kind: "priced" }, { kind: "unpriced" }], ([x, y]) => ({
      kind: "unpriced",
      models: y.models,
      knownMicros: microUsd(Math.max(x.micros, y.knownMicros)),
    }))
    .exhaustive(),
});
