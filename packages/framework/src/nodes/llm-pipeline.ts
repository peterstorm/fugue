// llm-pipeline — the shared LLM call pipeline behind both LLM node factories.

import type { z } from "zod";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { ConversationCachePolicy, LlmResponse } from "../types/llm.js";
import { isCacheInert } from "../types/token-usage.js";
import { cachePolicyLabel, planPromptCache } from "../llm/prompt-cache.js";
import type { NodeContext } from "../types/node.js";
import { type Result, ok, err } from "../types/result.js";
import { enrichLlmSpan } from "../tracing/index.js";
import { formatFrameworkError } from "../types/errors.js";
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
  const cached = ctx.cache && config.cacheKey !== null
    ? { store: ctx.cache, key: responseCacheKey(config.cacheKey, config.behaviour) }
    : null;

  if (cached) {
    try {
      const lookup = await cached.store.get(cached.key);
      if (lookup.hit) {
        const parsed = config.outputSchema.safeParse(lookup.value);
        if (parsed.success) return ok(parsed.data);
        ctx.logger.warn(
          `[${config.nodeId}] Cache hit failed schema validation, treating as miss`,
        );
      }
    } catch (e) {
      ctx.logger.warn(
        `[${config.nodeId}] Cache read failed (cacheKey=${cached.key}): ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  const attempt = async (): Promise<Result<LlmResponse<O>, FrameworkError>> => {
    const result = await callFn();
    if (!result.ok) return result;

    const parsed = config.outputSchema.safeParse(result.value.output);
    if (!parsed.success) {
      return err({
        kind: "validation" as const,
        nodeId: config.nodeId,
        message: `LLM output validation failed: ${parsed.error.message}`,
      });
    }
    return ok(result.value);
  };

  let result = await attempt();

  // FR-021: retry once on validation failure.
  if (!result.ok && result.error.kind === "validation" && !config.disableValidationRetry) {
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
      });
    }
  }

  if (!result.ok) return result;

  const llmResponse = result.value;

  const cachePolicy = cachePolicyLabel(config.cache);
  // `prompt-cache.ts` owns the policy-to-placement mapping; don't re-derive it.
  const cacheWriteTtl = planPromptCache(config.cache).ttl;
  enrichLlmSpan({
    model: config.behaviour.model,
    promptName: config.promptName,
    promptHash: config.behaviour.prompt,
    system: config.prompts.system,
    user: config.prompts.user,
    usage: llmResponse,
    cachePolicy,
    ...(cacheWriteTtl ? { cacheWriteTtl } : {}),
    thinking: llmResponse.thinking,
    contentFilter: ctx.contentFilter,
    // Both LLM nodes call `ctx.llm`, so it is the client that served this call.
    ...(ctx.llm?.provider === undefined ? {} : { provider: ctx.llm.provider }),
  });

  // A declared policy that neither wrote nor read did nothing, and the provider
  // says so only by omission (prefix below the model's minimum, or a volatile
  // byte broke the prefix match). Announce it.
  if (cachePolicy !== "none" && isCacheInert(llmResponse)) {
    ctx.logger.warn(
      `[${config.nodeId}] Prompt cache policy "${cachePolicy}" was declared but the provider ` +
        `reported no cache write and no cache read (${llmResponse.tokensIn} prompt tokens). ` +
        `Likely causes: the cacheable prefix is below this model's minimum, or content before ` +
        `the breakpoint changes between calls.`,
    );
  }

  const output = llmResponse.output as O;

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
