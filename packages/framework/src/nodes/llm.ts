import type { z } from "zod";
import type { NodeDef } from "../types/node.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { ModelCallSideEffects } from "../types/side-effects.js";
import type { LlmRequest, SingleShotCachePolicy } from "../types/llm.js";
import { type Result, ok, err } from "../types/result.js";
import { resourceName } from "../types/freshness.js";
import { stableHash } from "../shared/hash.js";
import { nodeId } from "../types/ids.js";
import { computePromptHash } from "../prompts/hash.js";
import { runLlmCallPipeline } from "./llm-pipeline.js";
import { llmSettings } from "./llm-behaviour.js";
import type { FieldCoverage, LlmBehaviour } from "../types/llm-behaviour.js";

/** `skipWhen` and `skipDefault` come together or not at all. */
type LlmSkipConfig<I, O> =
  | { readonly skipWhen?: undefined; readonly skipDefault?: undefined }
  | { readonly skipWhen: (input: I) => boolean; readonly skipDefault: O };

interface LlmNodeConfigBase<I, O> {
  readonly id: string;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  readonly promptName: string;
  readonly model: string;
  readonly buildInput: (input: I) => Record<string, unknown>;
  /**
   * Override the cache key (default hashes the input); the model, prompt,
   * thinking and output schema are always added. An edit to `buildInput` misses
   * the cache under neither key.
   */
  readonly computeCacheKey?: (input: I) => string;
  readonly thinking?: { type: "enabled"; budgetTokens: number };
  /** System prompt; a generic assistant frame when omitted. */
  readonly system?: string;
  /**
   * Provider-side prompt caching, opt-in (omitted ≡ `{ kind: "none" }`).
   * `static-prefix` caches the shared system prompt; the per-input user message
   * stays uncached. Worth it only when the node runs repeatedly within the TTL
   * and the prefix clears the model's minimum cacheable size.
   */
  readonly cache?: SingleShotCachePolicy;
}

export type LlmNodeConfig<I, O> =
  LlmNodeConfigBase<I, O> & LlmSkipConfig<I, O>;

/** Every authored field is tracked in the behaviour or excluded with a reason; a new one fails to compile here. */
export const LLM_NODE_FIELD_COVERAGE = {
  model: { tracked: "model" },
  promptName: { tracked: "prompt" },
  system: { tracked: "prompt" },
  thinking: { tracked: "thinking" },
  outputSchema: { tracked: "outputContract" },
  id: { excluded: "the node's identity" },
  inputSchema: { excluded: "tracked on the node" },
  buildInput: { excluded: "code has no stable identity" },
  computeCacheKey: { excluded: "chooses the key; the answer is the same" },
  cache: { excluded: "provider billing only" },
  skipWhen: { excluded: "code has no stable identity" },
  skipDefault: { excluded: "bypasses the model and the cache" },
} as const satisfies Record<
  keyof LlmNodeConfigBase<unknown, unknown> | keyof LlmSkipConfig<unknown, unknown>,
  FieldCoverage<keyof LlmBehaviour>
>;

const DEFAULT_SYSTEM_PROMPT = "You are an AI assistant. Follow the instructions in the user message and return structured output.";

/** Interpolates {{placeholder}} variables in a prompt template. */
export const interpolatePrompt = (template: string, vars: Record<string, unknown>): string =>
  Object.entries(vars).reduce(
    (t, [k, v]) => t.replaceAll(`{{${k}}}`, String(v ?? "")),
    template,
  );

/** LLM node; `promptName` is exposed for describe/manifest tooling. */
export type LlmNodeDef<I, O> =
  NodeDef<I, O, FrameworkError, readonly ["llm", "prompts"], ModelCallSideEffects> & {
    readonly id: NodeId;
    readonly promptName: string;
  };

export const createLlmNode = <I, O>(
  config: LlmNodeConfig<I, O>,
): LlmNodeDef<I, O> => {
  const id = nodeId(config.id);
  const systemPrompt = config.system ?? DEFAULT_SYSTEM_PROMPT;
  const { model, outputSchema, thinking } = config;
  // Hashes the prompt sources (system + un-interpolated template), not the message.
  const promptHashOf = (template: string): string => computePromptHash(`${systemPrompt}\u0000${template}`);
  const settings = () => llmSettings({ model, outputSchema, thinking });
  return {
    id,
    kind: "llm",
    inputSchema: config.inputSchema,
    outputSchema,
    requires: ["llm", "prompts"] as const,
    sideEffects: { kind: "external-call", resource: resourceName(`llm:${model}`) },
    confidence: { mode: "none" },
    promptName: config.promptName,
    llmBehaviour: {
      settings,
      promptHash: (prompts) => {
        const template = prompts?.get(config.promptName);
        return template ? promptHashOf(template) : null;
      },
    },
    run: async (input, ctx): Promise<Result<O, FrameworkError>> => {
      if (config.skipWhen?.(input)) {
        return ok(config.skipDefault as O);
      }

      const promptTemplate = ctx.prompts.get(config.promptName);
      if (!promptTemplate) {
        return err({ kind: "prompt-not-found", promptName: config.promptName, reason: "prompt not registered" });
      }

      const vars = config.buildInput(input);
      const userMessage = interpolatePrompt(promptTemplate, vars);
      const cacheKey = config.computeCacheKey?.(input) ?? `${config.id}:${stableHash(input)}`;

      return runLlmCallPipeline(
        {
          nodeId: id,
          behaviour: { ...settings(), prompt: promptHashOf(promptTemplate) },
          outputSchema,
          prompts: { system: systemPrompt, user: userMessage },
          cacheKey,
          promptName: config.promptName,
          cache: config.cache,
        },
        () => {
          const req: LlmRequest<O> = {
            system: systemPrompt,
            user: userMessage,
            model,
            schema: outputSchema,
            nodeId: id,
            tracer: ctx.tracer,
            ...(thinking ? { thinking } : {}),
            ...(config.cache ? { cache: config.cache } : {}),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          };
          return ctx.llm.sendStructured(req);
        },
        ctx,
      );
    },
  };
};
