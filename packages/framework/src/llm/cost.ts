import { fwLogger } from "../logger.js";
import type { CacheTtl } from "../types/llm.js";
import type { Spend } from "../types/spend.js";
import {
  NO_MICROS,
  pricedCall,
  unknownUsageCall,
  unpricedCall,
  usdToMicros,
} from "../types/spend.js";
import type { TokenUsage } from "../types/token-usage.js";
import { totalTokens, uncachedInputTokens } from "../types/token-usage.js";

/** Per-million-token rates for one model. */
export interface CostRates {
  readonly inputPer1M: number;
  readonly outputPer1M: number;
}

const rates = (inputPer1M: number, outputPer1M: number): Readonly<CostRates> =>
  Object.freeze({ inputPer1M, outputPer1M });

/**
 * Framework pricing authority. Both admission and settlement read this exact,
 * deeply frozen object; tenant/DAG code cannot mutate first-call pricing.
 */
export const PRICE_TABLE: Readonly<Record<string, Readonly<CostRates>>> = Object.freeze({
  // Anthropic
  "claude-sonnet-4-20250514": rates(3.0, 15.0),
  "claude-haiku-4-20250514": rates(0.8, 4.0),
  "claude-3-5-sonnet-20241022": rates(3.0, 15.0),
  "claude-3-5-haiku-20241022": rates(0.8, 4.0),
  "claude-3-opus-20240229": rates(15.0, 75.0),
  "claude-3-sonnet-20240229": rates(3.0, 15.0),
  "claude-3-haiku-20240307": rates(0.25, 1.25),
  // OpenAI
  "gpt-4o": rates(2.5, 10.0),
  "gpt-4o-mini": rates(0.15, 0.6),
  "gpt-4o-2024-11-20": rates(2.5, 10.0),
  "gpt-4-turbo": rates(10.0, 30.0),
  "o3-mini": rates(1.1, 4.4),
  "o4-mini": rates(1.1, 4.4),
  "gpt-5-mini": rates(0.3, 1.25),
});

/** Whether the framework pricing authority has an entry for `model`. */
export const isPricedModel = (model: string): boolean =>
  Object.hasOwn(PRICE_TABLE, model);

/**
 * Rates for a model, or zeroes when unpriced, without `computeCostUsd`'s
 * warning (the span enricher must not log once per span).
 */
export const costRatesFor = (model: string): CostRates =>
  PRICE_TABLE[model] ?? { inputPer1M: 0, outputPer1M: 0 };

/** The TTL a cache write is billed at when a caller does not name one (shared with the host's metered decorator). */
export const DEFAULT_CACHE_TTL: CacheTtl = "5m";

/**
 * Price multipliers applied to the base input rate, by how the prompt tokens
 * were billed. Cached reads are the reason prompt caching pays; the write
 * premium is the reason it is opt-in.
 *
 * A 5-minute entry breaks even on the second request (1.25 + 0.1 < 2.0); a
 * 1-hour entry on the third (2.0 + 0.2 < 3.0).
 */
export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_MULTIPLIER: Readonly<Record<CacheTtl, number>> = Object.freeze({
  "5m": 1.25,
  "1h": 2.0,
});

/**
 * The cost calculation every USD figure derives from, split by how each token
 * was billed (charging cache reads at the full input rate would overstate a
 * cached run ~10x). `writeTtl` is a parameter rather than a `TokenUsage` field:
 * it is fixed per request, and keeps the usage value a simple monoid. The
 * components are emitted on the `llm.cost` span event; `total` is what cost
 * callers read.
 *
 * @satisfies FR-PC-008 — cache-write weighted by TTL, cache-read at 0.1x
 */
export interface CostBreakdownUsd {
  readonly uncachedInput: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
  readonly total: number;
}

export const costBreakdownUsd = (
  rates: CostRates,
  usage: TokenUsage,
  writeTtl: CacheTtl = DEFAULT_CACHE_TTL,
): CostBreakdownUsd => {
  const perMillion = (tokens: number, rate: number): number => (tokens * rate) / 1_000_000;
  const uncachedInput = perMillion(uncachedInputTokens(usage), rates.inputPer1M);
  const cacheWrite = perMillion(
    usage.cacheWriteTokens * CACHE_WRITE_MULTIPLIER[writeTtl],
    rates.inputPer1M,
  );
  const cacheRead = perMillion(usage.cacheReadTokens * CACHE_READ_MULTIPLIER, rates.inputPer1M);
  const output = perMillion(usage.tokensOut, rates.outputPer1M);
  return {
    uncachedInput,
    cacheWrite,
    cacheRead,
    output,
    total: uncachedInput + cacheWrite + cacheRead + output,
  };
};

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
 * `calls` is 1 for a `sendWithTools` loop too: its turns are folded into one
 * `TokenUsage` before it settles.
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

/**
 * Cost of one call (or an accumulated run) in USD, warning once per call when
 * the model has no price-table entry. Per-span enrichment uses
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
