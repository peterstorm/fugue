import type { z } from "zod";
import type { NodeDef } from "../types/node.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type {
  ConversationCachePolicy,
  LlmClient,
  SendWithToolsRequest,
  ToolDef,
} from "../types/llm.js";
import { type Result, ok } from "../types/result.js";
import { resourceName } from "../types/freshness.js";
import { stableHash } from "../shared/hash.js";
import { nodeId } from "../types/ids.js";
import { computePromptHash } from "../prompts/hash.js";
import { runLlmCallPipeline } from "./llm-pipeline.js";

/** `skipWhen` and `skipDefault` come together or not at all. */
type LlmWithToolsSkipConfig<I, O> =
  | { readonly skipWhen?: undefined; readonly skipDefault?: undefined }
  | { readonly skipWhen: (input: I) => boolean; readonly skipDefault: O };

interface LlmWithToolsNodeConfigBase<I, O> {
  readonly id: string;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  readonly model: string;
  readonly tools: readonly ToolDef<unknown, unknown>[];
  readonly toolChoice?: SendWithToolsRequest<O>["toolChoice"];
  /** Cap on tool-use turns. Default 10. */
  readonly maxIterations?: number;
  readonly thinking?: { type: "enabled"; budgetTokens: number };
  /** Inline system prompt; the fallback when the registry has no `<promptName>-system`. */
  readonly system?: string;
  /** Registry prompt name; `<promptName>-system` is loaded via `ctx.prompts` at call time. */
  readonly promptName?: string;
  readonly buildUser: (input: I) => string;
  /**
   * Override the cache key (default hashes the user message, tool names and
   * input). The model and a system-prompt fingerprint are always added; the
   * user message and tool names are not, so a custom key must cover those.
   */
  readonly computeCacheKey?: (input: I) => string;
  /** Disable the FR-021 validation retry. Default `false` (one retry). */
  readonly disableValidationRetry?: boolean;
  /**
   * Provider-side prompt caching, opt-in (omitted ≡ `{ kind: "none" }`). A tool
   * loop re-sends its whole history every turn, so `{ kind: "conversation" }`
   * usually pays for itself from the second turn; `static-prefix` suits
   * one-turn loops with a widely shared prefix.
   */
  readonly cache?: ConversationCachePolicy;
}

export type LlmWithToolsNodeConfig<I, O> =
  LlmWithToolsNodeConfigBase<I, O> & LlmWithToolsSkipConfig<I, O>;

/** Tool-using LLM node; `promptName` is exposed for describe/manifest tooling. */
export type LlmWithToolsNodeDef<I, O> =
  NodeDef<I, O, FrameworkError, readonly ["llm"]> & {
    readonly id: NodeId;
    readonly promptName?: string;
  };

/** Like `createLlmNode`, but via `sendWithTools` so the model can call tools before answering. */
export const createLlmWithToolsNode = <I, O>(
  config: LlmWithToolsNodeConfig<I, O>,
): LlmWithToolsNodeDef<I, O> => {
  const id = nodeId(config.id);
  return {
    id,
    kind: "llm",
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema,
    requires: ["llm"] as const,
    sideEffects: { kind: "external-call", resource: resourceName(`llm:${config.model}`) },
    confidence: { mode: "none" },
    ...(config.promptName !== undefined && { promptName: config.promptName }),
    run: async (input, ctx): Promise<Result<O, FrameworkError>> => {
      if (config.skipWhen?.(input)) {
        return ok(config.skipDefault as O);
      }

      const llmClient: LlmClient = ctx.llm;

      // `prompts` is opt-in (not in `requires`); the registry entry wins when present.
      let systemPrompt = config.system ?? "";
      if (config.promptName && ctx.prompts) {
        const registrySystem = ctx.prompts.get(`${config.promptName}-system`);
        if (registrySystem) systemPrompt = registrySystem;
      }
      if (!systemPrompt) {
        systemPrompt =
          "You are an AI assistant. Use the registered tools as needed and return structured output.";
      }

      const userMessage = config.buildUser(input);

      const toolNamesHash = stableHash(config.tools.map((t) => t.name).slice().sort());
      const cacheKey =
        config.computeCacheKey?.(input) ??
        `${config.id}:${stableHash({
          user: userMessage,
          toolNamesHash,
          input,
        })}`;
      // Only the system prompt is a prompt source here; the user message is input.
      const promptFingerprint = computePromptHash(systemPrompt);

      return runLlmCallPipeline(
        {
          nodeId: id,
          model: config.model,
          outputSchema: config.outputSchema,
          prompts: { system: systemPrompt, user: userMessage },
          cacheKey,
          disableValidationRetry: config.disableValidationRetry,
          promptName: config.promptName,
          promptFingerprint,
          thinking: config.thinking,
          cache: config.cache,
        },
        () => {
          const req: SendWithToolsRequest<O> = {
            system: systemPrompt,
            user: userMessage,
            model: config.model,
            tools: config.tools,
            schema: config.outputSchema,
            maxIterations: config.maxIterations,
            toolChoice: config.toolChoice,
            nodeId: id,
            ...(config.thinking ? { thinking: config.thinking } : {}),
            ...(config.cache ? { cache: config.cache } : {}),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          };
          return llmClient.sendWithTools(req, ctx);
        },
        ctx,
      );
    },
  };
};
