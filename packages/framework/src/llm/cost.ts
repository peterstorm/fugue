import { fwLogger } from "../logger.js";
import type { CacheTtl } from "../types/llm.js";
import type { Spend } from "../types/spend.js";
import {
  NO_MICROS,
  NO_SPEND,
  addSpend,
  pricedCall,
  unknownUsageCall,
  unpricedCall,
  usdToMicros,
} from "../types/spend.js";
import type { TokenUsage } from "../types/token-usage.js";
import { totalTokens, uncachedInputTokens } from "../types/token-usage.js";

/** Per-million-token rates of one request. */
export interface TokenRates {
  readonly inputPer1M: number;
  readonly outputPer1M: number;
  /** A prompt token served from the provider's cache; the discount differs per model. */
  readonly cacheReadPer1M: number;
}

/** What one model costs. */
export interface CostRates extends TokenRates {
  /** The rates of a request whose whole prompt is longer than `aboveTokens`. */
  readonly longPrompt?: { readonly aboveTokens: number; readonly rates: TokenRates };
}

const rates = (inputPer1M: number, cacheReadPer1M: number, outputPer1M: number): Readonly<TokenRates> =>
  Object.freeze({ inputPer1M, cacheReadPer1M, outputPer1M });

const FABLE_5_2 = rates(8, 0.2, 40);
const FABLE_5_1 = rates(10, 0.25, 50);
const FABLE_5 = rates(10, 1, 50);
const OPUS_5_5 = rates(4, 0.2, 20);
const OPUS_4_5 = rates(5, 0.5, 25);
const SONNET_5_5 = rates(2, 0.1, 10);
const SONNET_4 = rates(3, 0.3, 15);
const HAIKU_4_5 = rates(1, 0.1, 5);
const GPT_4O = rates(2.5, 1.25, 10);

/**
 * Framework pricing authority. Both admission and settlement read this exact,
 * deeply frozen object; tenant/DAG code cannot mutate first-call pricing.
 *
 * Input, cached input and output, as the providers list them for their own API
 * (platform.claude.com and developers.openai.com, 2026-12-30). A cloud
 * platform's own model ids are not here: it sets its own prices.
 */
export const PRICE_TABLE: Readonly<Record<string, Readonly<CostRates>>> = Object.freeze({
  // Anthropic
  "claude-fable-5-2": FABLE_5_2,
  "claude-mythos-5-2": FABLE_5_2,
  "claude-fable-5-1": FABLE_5_1,
  "claude-mythos-5-1": FABLE_5_1,
  "claude-fable-5": FABLE_5,
  "claude-mythos-5": FABLE_5,
  "claude-opus-5-6": OPUS_5_5,
  "claude-opus-5-5": OPUS_5_5,
  "claude-opus-5": OPUS_4_5,
  "claude-opus-4-8": OPUS_4_5,
  "claude-opus-4-7": OPUS_4_5,
  "claude-opus-4-6": OPUS_4_5,
  "claude-opus-4-5": OPUS_4_5,
  "claude-opus-4-5-20251101": OPUS_4_5,
  "claude-sonnet-5-6": SONNET_5_5,
  "claude-sonnet-5-5": SONNET_5_5,
  "claude-sonnet-5": rates(2, 0.2, 10),
  "claude-sonnet-4-6": SONNET_4,
  "claude-haiku-5-5": Object.freeze({
    ...rates(0.1, 0.01, 0.5),
    longPrompt: Object.freeze({ aboveTokens: 100_000, rates: rates(0.5, 0.05, 2.5) }),
  }),
  "claude-haiku-4-5": HAIKU_4_5,
  "claude-haiku-4-5-20251001": HAIKU_4_5,
  // Anthropic, retired
  "claude-sonnet-4-20250514": SONNET_4,
  "claude-haiku-4-20250514": rates(0.8, 0.08, 4),
  "claude-3-5-sonnet-20241022": SONNET_4,
  "claude-3-5-haiku-20241022": rates(0.8, 0.08, 4),
  "claude-3-opus-20240229": rates(15, 1.5, 75),
  "claude-3-sonnet-20240229": SONNET_4,
  "claude-3-haiku-20240307": rates(0.25, 0.03, 1.25),
  // OpenAI
  "gpt-4o": GPT_4O,
  "gpt-4o-mini": rates(0.15, 0.075, 0.6),
  "gpt-4o-2024-11-20": GPT_4O,
  // Lists no cached price, so a cached token costs the full input price.
  "gpt-4-turbo": rates(10, 10, 30),
  "o3-mini": rates(1.1, 0.55, 4.4),
  "o4-mini": rates(1.1, 0.275, 4.4),
  "gpt-5-mini": rates(0.25, 0.025, 2),
});

/** Whether the framework pricing authority has an entry for `model`. */
export const isPricedModel = (model: string): boolean =>
  Object.hasOwn(PRICE_TABLE, model);

/**
 * Rates for a model, or zeroes when unpriced, without `computeCostUsd`'s
 * warning (the span enricher must not log once per span).
 */
export const costRatesFor = (model: string): CostRates =>
  PRICE_TABLE[model] ?? rates(0, 0, 0);

/** The TTL a cache write is billed at when a caller does not name one (shared with the host's metered decorator). */
export const DEFAULT_CACHE_TTL: CacheTtl = "5m";

/**
 * What a cache write costs, as a multiple of the base input rate. The premium
 * is the reason prompt caching is opt-in. A cached read of a Claude
 * model that is served costs at most 0.1x, so a 5-minute entry breaks even on
 * the second request (1.25 + 0.1 < 2.0) and a 1-hour entry on the third
 * (2.0 + 0.2 < 3.0).
 */
export const CACHE_WRITE_MULTIPLIER: Readonly<Record<CacheTtl, number>> = Object.freeze({
  "5m": 1.25,
  "1h": 2.0,
});

/**
 * The cost calculation every USD figure derives from, split by how each token
 * was billed (charging cache reads at the full input rate would overstate a
 * cached run, up to 40x). `writeTtl` is a parameter rather than a `TokenUsage` field:
 * it is fixed per request, and keeps the usage value a simple monoid. The
 * components are emitted on the `llm.cost` span event; `total` is what cost
 * callers read.
 *
 * @satisfies FR-PC-008 — cache-write weighted by TTL, cache-read at the model's rate
 */
export interface CostBreakdownUsd {
  readonly uncachedInput: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
  readonly total: number;
}

/**
 * The rates that one request of this size is billed at. A tool loop prices
 * each turn's own usage (see `costBreakdownOfTurns` and `spendOfTurns`); pricing
 * their sum would bill short turns at the long-prompt rate.
 */
const ratesOf = ({ longPrompt, ...standard }: CostRates, { tokensIn }: TokenUsage): TokenRates =>
  longPrompt !== undefined && tokensIn > longPrompt.aboveTokens ? longPrompt.rates : standard;

export const costBreakdownUsd = (
  modelRates: CostRates,
  usage: TokenUsage,
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): CostBreakdownUsd => {
  const perMillion = (tokens: number, rate: number): number => (tokens * rate) / 1_000_000;
  const billed = ratesOf(modelRates, usage);
  const uncachedInput = perMillion(uncachedInputTokens(usage), billed.inputPer1M);
  const cacheWrite = perMillion(
    usage.cacheWriteTokens * CACHE_WRITE_MULTIPLIER[writeTtl],
    billed.inputPer1M,
  );
  const cacheRead = perMillion(usage.cacheReadTokens, billed.cacheReadPer1M);
  const output = perMillion(usage.tokensOut, billed.outputPer1M);
  return {
    uncachedInput,
    cacheWrite,
    cacheRead,
    output,
    total: uncachedInput + cacheWrite + cacheRead + output,
  };
};

const ZERO_COST_BREAKDOWN: CostBreakdownUsd = Object.freeze({
  uncachedInput: 0,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  total: 0,
});

const addBreakdown = (a: CostBreakdownUsd, b: CostBreakdownUsd): CostBreakdownUsd => ({
  uncachedInput: a.uncachedInput + b.uncachedInput,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cacheRead: a.cacheRead + b.cacheRead,
  output: a.output + b.output,
  total: a.total + b.total,
});

/**
 * Cost of a multi-turn loop, summing each turn's own breakdown so long-prompt
 * tiers price each turn against its own prompt size rather than the loop total.
 */
export const costBreakdownOfTurns = (
  modelRates: CostRates,
  turns: readonly TokenUsage[],
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): CostBreakdownUsd =>
  turns.reduce<CostBreakdownUsd>(
    (sum, usage) => addBreakdown(sum, costBreakdownUsd(modelRates, usage, writeTtl)),
    ZERO_COST_BREAKDOWN,
  );

/** The total from {@link costBreakdownUsd}, for callers that need only the figure. */
export const costUsd = (
  rates: CostRates,
  usage: TokenUsage,
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): number => costBreakdownUsd(rates, usage, writeTtl).total;

/**
 * One settled call, measured on every axis a budget can limit: the only
 * producer of priced budget-facing cost (`spendOfUnknownCall` covers calls
 * whose usage cannot be trusted, and never prices).
 *
 * An unknown model neither logs (this runs on every call) nor returns zero
 * (that would make it free past a dollar budget): it returns an `unpriced`
 * spend carrying the model name to whoever refuses the run.
 *
 * `calls` is 1 for one provider round trip. A tool loop settles every turn
 * through this function; {@link spendOfTurns} prices a captured turn list when
 * the loop did not meter each turn itself.
 */
export const spendOfCall = (
  model: string,
  usage: TokenUsage,
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): Spend => {
  const tokens = totalTokens(usage);
  const rates = PRICE_TABLE[model];
  if (rates === undefined) return unpricedCall(tokens, model);
  const usd = costUsd(rates, usage, writeTtl);
  // A non-finite figure means self-inconsistent usage (a missing field made a
  // subtraction NaN). `usdToMicros` would sanitize it to zero, i.e. free;
  // `unpriced` fails closed.
  return Number.isFinite(usd)
    ? pricedCall(tokens, usdToMicros(usd))
    : unpricedCall(tokens, model);
};

/**
 * One attempted call whose provider did not report trustworthy usage.
 * The call axis remains exact; token and USD admission become fail-closed.
 */
export const spendOfUnknownCall = (model: string): Spend =>
  unknownUsageCall(
    isPricedModel(model)
      ? { kind: "priced", micros: NO_MICROS }
      : unpricedCall(0, model).usd,
  );

/** One settled multi-turn loop: each turn is priced at its own prompt size. */
export const spendOfTurns = (
  model: string,
  turns: readonly TokenUsage[],
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): Spend =>
  turns.reduce<Spend>(
    (sum, usage) => addSpend(sum, spendOfCall(model, usage, writeTtl)),
    NO_SPEND,
  );

/**
 * Cost of one call in USD, warning when the model has no price-table entry. Add
 * the costs of several calls, not their usage: a long prompt has its own price. Per-span enrichment uses
 * `costUsd(costRatesFor(model), …)` to avoid a log line per span.
 */
export function computeCostUsd(
  model: string,
  usage: TokenUsage,
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): number {
  const entry = PRICE_TABLE[model];
  if (!entry) {
    fwLogger().warn(`[cost] Unknown model "${model}", returning cost 0`);
    return 0;
  }
  return costUsd(entry, usage, writeTtl);
}
