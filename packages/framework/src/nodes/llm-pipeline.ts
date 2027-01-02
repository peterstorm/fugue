// llm-pipeline — the shared LLM call pipeline behind both LLM node factories.

import type { z } from "zod";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { ConversationCachePolicy, LlmResponse } from "../types/llm.js";
import { NO_TOKENS, addUsage, isCacheInert, pickUsage } from "../types/token-usage.js";
import type { TokenUsage } from "../types/token-usage.js";
import { cachePolicyLabel, planPromptCache, providerReportsPromptCache } from "../llm/prompt-cache.js";
import type { NodeContext } from "../types/node.js";
import { type Result, ok, err } from "../types/result.js";
import { enrichLlmSpan } from "../tracing/index.js";
import { formatFrameworkError, usageOfError } from "../types/errors.js";
import { stableHash } from "../shared/hash.js";
import type { ResolvedLlmBehaviour } from "../types/llm-behaviour.js";

export interface LlmPipelineConfig<O> {
  readonly nodeId: NodeId;
  /** What the call sends that can change its answer: part of the Response Cache key, and read by the span. */
  readonly behaviour: ResolvedLlmBehaviour;
  readonly outputSchema: z.ZodType<O>;
  readonly prompts: { readonly system: string; readonly user: string };
  /**
   * The caller's key; the pipeline adds the behaviour (`responseCacheKey`).
   * `null` leaves the Response Cache out: a stored answer would skip an effect.
   */
  readonly cacheKey: string | null;
  readonly disableValidationRetry?: boolean | undefined;
  readonly promptName?: string | undefined;
  /** The declared prompt-cache policy, stamped on the span and checked for inertness. */
  readonly cache?: ConversationCachePolicy | undefined;
}

/**
 * The Response Cache key. The behaviour is added here, not by the factories, so
 * changing any part of it misses the old outputs even under a custom
 * `computeCacheKey`. It forms one fixed-length suffix, so no choice of caller
 * key and model name can spell another pair's key.
 */
const responseCacheKey = (cacheKey: string, behaviour: ResolvedLlmBehaviour): string =>
  `${cacheKey}:${stableHash(behaviour)}`;

/** The call-strategy seam (`sendStructured` or `sendWithTools`); the caller closes over client, prompts and ctx. */
export type LlmCallFn<O> = () => Promise<Result<LlmResponse<O>, FrameworkError>>;

/**
 * cache-read → call → validate + FR-021 single retry → span enrichment →
 * cache-write. Cache reads and writes are best-effort and never fail a run.
 */
export const runLlmCallPipeline = async <O>(
  config: LlmPipelineConfig<O>,
  callFn: LlmCallFn<O>,
  ctx: NodeContext,
): Promise<Result<O, FrameworkError>> => {
  const cachePolicy = cachePolicyLabel(config.cache);
  // `prompt-cache.ts` owns the policy-to-placement mapping; don't re-derive it.
  const cacheWriteTtl = planPromptCache(config.cache).ttl;
  const provider = ctx.llm?.provider;
  const spanBase = {
    model: config.behaviour.model,
    promptName: config.promptName,
    promptHash: config.behaviour.prompt,
    system: config.prompts.system,
    user: config.prompts.user,
    cachePolicy,
    contentFilter: ctx.contentFilter,
    ...(provider === undefined ? {} : { provider }),
  } as const;
  const cached = ctx.cache && config.cacheKey !== null
    ? { store: ctx.cache, key: responseCacheKey(config.cacheKey, config.behaviour) }
    : null;

  if (cached) {
    try {
      const lookup = await cached.store.get(cached.key);
      if (lookup.hit) {
        const parsed = config.outputSchema.safeParse(lookup.value);
        if (parsed.success) {
          // A cache hit is still an answer to the node: record it on the span
          // with zero usage and no provider round trip.
          enrichLlmSpan({ ...spanBase, usage: NO_TOKENS, cacheHit: true });
          return ok(parsed.data);
        }
        ctx.logger.warn(
          `[${config.nodeId}] Cache hit failed schema validation, treating as miss: ${parsed.error.message}`,
        );
      }
    } catch (e) {
      ctx.logger.warn(
        `[${config.nodeId}] Cache read failed (cacheKey=${cached.key}): ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  let accumulatedUsage: TokenUsage | undefined;
  const addAttemptUsage = (usage: TokenUsage | undefined): void => {
    if (usage === undefined) return;
    accumulatedUsage = accumulatedUsage === undefined ? usage : addUsage(accumulatedUsage, usage);
  };
  const attempt = async (): Promise<Result<LlmResponse<O>, FrameworkError>> => {
    const result = await callFn();
    if (!result.ok) {
      addAttemptUsage(usageOfError(result.error));
      return result;
    }
    addAttemptUsage(pickUsage(result.value));

    const parsed = config.outputSchema.safeParse(result.value.output);
    if (!parsed.success) {
      return err({
        kind: "llm-output-invalid" as const,
        nodeId: config.nodeId,
        message: `LLM output validation failed: ${parsed.error.message}`,
        usage: pickUsage(result.value),
      });
    }
    return ok(accumulatedUsage === undefined ? result.value : { ...result.value, ...accumulatedUsage });
  };

  let result = await attempt();
  let validationRetried = false;

  // FR-021: retry once when the model's answer did not fit the schema.
  // Deterministic client `validation` errors are not model answers; retrying
  // them would only mask them as `retry-exhausted`.
  if (!result.ok && result.error.kind === "llm-output-invalid" && !config.disableValidationRetry) {
    validationRetried = true;
    result = await attempt();
    if (!result.ok) {
      return err({
        kind: "retry-exhausted" as const,
        nodeId: config.nodeId,
        attempts: 2,
        lastError: formatFrameworkError(result.error),
        rootErrorKind:
          result.error.kind === "retry-exhausted"
            ? result.error.rootErrorKind
            : result.error.kind,
        ...(accumulatedUsage === undefined ? {} : { usage: accumulatedUsage }),
      });
    }
  }

  if (!result.ok) return result;

  const llmResponse = result.value;
  const turnUsages = validationRetried ? undefined : llmResponse.turns;
  const responseForOutput = validationRetried && llmResponse.turns !== undefined
    ? (() => {
        const { turns: discardedTurns, ...rest } = llmResponse;
        void discardedTurns;
        return rest;
      })()
    : llmResponse;

  enrichLlmSpan({
    ...spanBase,
    usage: responseForOutput,
    ...(cacheWriteTtl ? { cacheWriteTtl } : {}),
    thinking: responseForOutput.thinking,
    ...(turnUsages === undefined || turnUsages.length === 0 ? {} : { turnUsages }),
  });

  // A declared policy that neither wrote nor read did nothing, and the provider
  // says so only by omission (prefix below the model's minimum, or a volatile
  // byte broke the prefix match). Announce it. OpenAI and CLI providers cache
  // automatically or outside framework control, so a zero write figure is not
  // an inert policy.
  const providerReportCache = providerReportsPromptCache(provider);
  if (cachePolicy !== "none" && providerReportCache && isCacheInert(llmResponse)) {
    ctx.logger.warn(
      `[${config.nodeId}] Prompt cache policy "${cachePolicy}" was declared but the provider ` +
        `reported no cache write and no cache read (${llmResponse.tokensIn} prompt tokens). ` +
        `Likely causes: the cacheable prefix is below this model's minimum, or content before ` +
        `the breakpoint changes between calls.`,
    );
  }

  const output = responseForOutput.output as O;

  // No per-call TTL: expiry belongs to the adapter (per-DAG cacheTtlMs).
  if (cached) {
    try {
      const setResult = await cached.store.set(cached.key, output);
      if (!setResult.ok) {
        ctx.logger.warn(
          `[${config.nodeId}] Cache write failed: ${setResult.error.kind === "cache-error" ? setResult.error.message : String(setResult.error)}`,
        );
      }
    } catch (e) {
      ctx.logger.warn(
        `[${config.nodeId}] Cache write threw: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  return ok(output);
};
