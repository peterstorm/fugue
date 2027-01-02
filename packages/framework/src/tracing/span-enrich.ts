/**
 * Shared span enrichment for LLM calls (the LLM and eval-judge nodes), using
 * vendor-neutral flat attributes and span events; backend exporters translate.
 */
import { trace, type Span } from "@opentelemetry/api";
import { costBreakdownOfTurns, costBreakdownUsd, costRatesFor, isPricedModel } from "../llm/cost.js";
import { providerReportsPromptCache } from "../llm/prompt-cache.js";
import type { CacheTtl, ConversationCachePolicy, GenAiProvider } from "../types/llm.js";
import type { TokenUsage } from "../types/token-usage.js";
import { isCacheInert } from "../types/token-usage.js";
import type { ContentFilter } from "./content-filter.js";
import { resolveContentFilter } from "./content-filter.js";
import {
  AI_LLM_CACHE_HIT,
  AI_LLM_COST_PRICED,
  AI_LLM_COST_USD,
  AI_LLM_HAS_THINKING,
  GEN_AI_REQUEST_MODEL,
  genAiProviderAttributes,
  AI_PROMPT_CACHE_EFFECTIVE,
  AI_PROMPT_CACHE_POLICY,
  GEN_AI_USAGE_CACHE_READ_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_TOKENS,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  EVENT_GEN_AI_ASSISTANT_MESSAGE,
  EVENT_GEN_AI_SYSTEM_MESSAGE,
  EVENT_GEN_AI_USER_MESSAGE,
  EVENT_LLM_COST,
} from "./semantic-conventions.js";

export interface EnrichLlmSpanOpts {
  readonly model: string;
  readonly promptName?: string | undefined;
  /** Fingerprint of the prompt sources — ties a trace to the prompt version that produced it. */
  readonly promptHash?: string;
  readonly system: string;
  readonly user: string;
  readonly usage: TokenUsage;
  /** Drives `ai.prompt_cache.policy` and `ai.prompt_cache.effective`, which expose a policy that did nothing. */
  readonly cachePolicy?: ConversationCachePolicy["kind"];
  /** TTL of any cache entry this call wrote — sets the write premium in the cost. */
  readonly cacheWriteTtl?: CacheTtl | undefined;
  readonly thinking?: string | undefined;
  /** The client's provider (`LlmClient.provider`); absent → `gen_ai.system = unknown`, no provider name. */
  readonly provider?: GenAiProvider | undefined;
  /** True when the Response Cache answered; no provider round trip occurred. */
  readonly cacheHit?: boolean | undefined;
  /** Per-turn usage of a tool loop, so each turn is priced at its own prompt size. */
  readonly turnUsages?: readonly TokenUsage[] | undefined;
  /**
   * Applied to prompt/thinking before attaching to spans; `null`/`undefined`
   * fully redacts. Use `piiScrubber` or `IDENTITY_FILTER`.
   */
  readonly contentFilter?: ContentFilter | null | undefined;
}

type CostBreakdown = ReturnType<typeof costBreakdownUsd>;

const setRequestAttributes = (span: Span, opts: EnrichLlmSpanOpts, costUsd: number): void => {
  span.setAttribute(GEN_AI_REQUEST_MODEL, opts.model);
  span.setAttributes(genAiProviderAttributes(opts.provider));
  span.setAttribute(GEN_AI_USAGE_INPUT_TOKENS, opts.usage.tokensIn);
  span.setAttribute(GEN_AI_USAGE_OUTPUT_TOKENS, opts.usage.tokensOut);
  span.setAttribute(GEN_AI_USAGE_CACHE_WRITE_TOKENS, opts.usage.cacheWriteTokens);
  span.setAttribute(GEN_AI_USAGE_CACHE_READ_TOKENS, opts.usage.cacheReadTokens);
  span.setAttribute(AI_LLM_COST_USD, costUsd);
  span.setAttribute(AI_LLM_COST_PRICED, isPricedModel(opts.model));
  if (opts.cacheHit === true) span.setAttribute(AI_LLM_CACHE_HIT, true);
  if (opts.cachePolicy !== undefined) {
    span.setAttribute(AI_PROMPT_CACHE_POLICY, opts.cachePolicy);
    // Only meaningful for a provider call that asked for caching and can report
    // a write/read split. OpenAI and CLI providers cache automatically or
    // outside framework control; a Response Cache hit never reached a provider.
    const providerReportsCache = providerReportsPromptCache(opts.provider);
    if (opts.cachePolicy !== "none" && opts.cacheHit !== true && providerReportsCache) {
      span.setAttribute(AI_PROMPT_CACHE_EFFECTIVE, !isCacheInert(opts.usage));
    }
  }
  if (opts.promptHash !== undefined) span.setAttribute("ai.prompt_hash", opts.promptHash);
};

/**
 * The filter-or-redact rule of the GenAI message events: filtered text under
 * `<field>`, or — with no filter — the text never leaves the process and the
 * event carries `<field>_redacted` plus the original length.
 */
const contentAttrs = (
  filter: ContentFilter | null,
  field: "content" | "reasoning_content",
  text: string,
): Record<string, string | number> =>
  filter
    ? { [field]: filter(text) }
    : { [`${field}_redacted`]: "true", [`${field}_chars`]: text.length };

// `prompt_name` rides on the system message as a non-spec framework attribute.
const addPromptEvents = (span: Span, opts: EnrichLlmSpanOpts, filter: ContentFilter | null): void => {
  span.addEvent(EVENT_GEN_AI_SYSTEM_MESSAGE, {
    role: "system",
    ...contentAttrs(filter, "content", opts.system),
    "ai.prompt_name": opts.promptName ?? "",
  });
  span.addEvent(EVENT_GEN_AI_USER_MESSAGE, {
    role: "user",
    ...contentAttrs(filter, "content", opts.user),
  });
};

// Framework-specific. `input_cost` stays the whole prompt side; the cache components refine it.
const addCostEvent = (span: Span, cost: CostBreakdown): void => {
  span.addEvent(EVENT_LLM_COST, {
    input_cost: cost.uncachedInput + cost.cacheWrite + cost.cacheRead,
    output_cost: cost.output,
    cache_write_cost: cost.cacheWrite,
    cache_read_cost: cost.cacheRead,
    total_cost: cost.total,
  });
};

// The spec does not standardize a reasoning field; `reasoning_content` is the framework's convention.
const addThinkingEvent = (span: Span, thinking: string, filter: ContentFilter | null): void => {
  span.setAttribute(AI_LLM_HAS_THINKING, true);
  span.addEvent(EVENT_GEN_AI_ASSISTANT_MESSAGE, {
    role: "assistant",
    ...contentAttrs(filter, "reasoning_content", thinking),
  });
};

/** Enrich the currently-active OTel span with LLM request/response details. */
export const enrichLlmSpan = (opts: EnrichLlmSpanOpts): void => {
  const otelSpan = trace.getActiveSpan();
  if (!otelSpan) return;

  // One cost implementation, shared with `computeCostUsd`; a loop's turns are
  // priced individually so a long-prompt tier applies per turn, not to the sum.
  const rates = costRatesFor(opts.model);
  const cost = opts.turnUsages !== undefined && opts.turnUsages.length > 0
    ? costBreakdownOfTurns(rates, opts.turnUsages, opts.cacheWriteTtl)
    : costBreakdownUsd(rates, opts.usage, opts.cacheWriteTtl);

  setRequestAttributes(otelSpan, opts, cost.total);
  const filter = resolveContentFilter(opts);
  addPromptEvents(otelSpan, opts, filter);
  addCostEvent(otelSpan, cost);
  if (opts.thinking) addThinkingEvent(otelSpan, opts.thinking, filter);
};
