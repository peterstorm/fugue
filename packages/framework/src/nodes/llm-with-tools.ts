import type { z } from "zod";
import type { NodeDef } from "../types/node.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { ModelCallSideEffects } from "../types/side-effects.js";
import type {
  ConversationCachePolicy,
  SendWithToolsRequest,
  AnyToolDef,
} from "../types/llm.js";
import { type Result, ok } from "../types/result.js";
import { resourceName } from "../types/freshness.js";
import { stableHash } from "../shared/hash.js";
import { isEffect } from "../shared/repeat-declaration.js";
import { copyTool, ensureToolEffects } from "../llm/tools.js";
import { nodeId } from "../types/ids.js";
import { computePromptHash } from "../prompts/hash.js";
import { runLlmCallPipeline } from "./llm-pipeline.js";
import { llmSettings } from "./llm-behaviour.js";
import type { FieldCoverage, LlmBehaviour, LlmSettings } from "../types/llm-behaviour.js";
import type { PromptAccess, TypedNodeContext } from "../types/node.js";

/** `skipWhen` and `skipDefault` come together or not at all. */
type LlmWithToolsSkipConfig<I, O> =
  | { readonly skipWhen?: undefined; readonly skipDefault?: undefined }
  | { readonly skipWhen: (input: I) => boolean; readonly skipDefault: O };

interface LlmWithToolsNodeConfigBase<I, O> {
  readonly id: string;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  readonly model: string;
  readonly tools: readonly AnyToolDef[];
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
   * Override the cache key (default hashes the user message and input). The
   * model, system prompt, thinking, output schema and tool settings are always
   * added; the user message is not, so a custom key must cover `buildUser`.
   * Refused when a tool reads or acts outside: such a node's answers are not cached.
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

/** Every authored field is tracked in the behaviour or excluded with a reason; a new one fails to compile here. */
export const LLM_WITH_TOOLS_NODE_FIELD_COVERAGE = {
  model: { tracked: "model" },
  promptName: { tracked: "prompt" },
  system: { tracked: "prompt" },
  thinking: { tracked: "thinking" },
  outputSchema: { tracked: "outputContract" },
  tools: { tracked: "tools" },
  toolChoice: { tracked: "toolChoice" },
  maxIterations: { tracked: "maxIterations" },
  id: { excluded: "the node's identity" },
  inputSchema: { excluded: "tracked on the node" },
  buildUser: { excluded: "code has no stable identity" },
  computeCacheKey: { excluded: "chooses the key; the answer is the same" },
  disableValidationRetry: { excluded: "retries only; an accepted answer is the same" },
  cache: { excluded: "provider billing only" },
  skipWhen: { excluded: "code has no stable identity" },
  skipDefault: { excluded: "bypasses the model and the cache" },
} as const satisfies Record<
  keyof LlmWithToolsNodeConfigBase<unknown, unknown> | keyof LlmWithToolsSkipConfig<unknown, unknown>,
  FieldCoverage<keyof LlmBehaviour>
>;

const DEFAULT_SYSTEM_PROMPT =
  "You are an AI assistant. Use the registered tools as needed and return structured output.";

/** Tool-using LLM node; `promptName` is exposed for describe/manifest tooling. */
export type LlmWithToolsNodeDef<I, O> =
  NodeDef<I, O, FrameworkError, readonly ["llm"], ModelCallSideEffects> & {
    readonly id: NodeId;
    readonly promptName?: string;
  };

/**
 * The node's own copy of its tools, so that no later change to the caller's list
 * can add an effect behind `acts`, and whether the node's answers can be cached.
 */
const ownTools = (
  { tools: given, computeCacheKey, id }: Pick<LlmWithToolsNodeConfig<never, unknown>, "tools" | "computeCacheKey" | "id">,
): {
  readonly tools: readonly AnyToolDef[];
  readonly acts: boolean;
  readonly cacheable: boolean;
} => {
  const tools = given.map((tool) => copyTool(tool, tool.name));
  ensureToolEffects(tools);
  const acts = tools.some(({ sideEffects }) => isEffect(sideEffects.kind));
  const reads = tools.some(({ sideEffects }) => sideEffects.kind === "reads");
  const cacheable = !acts && !reads;
  if (!cacheable && computeCacheKey !== undefined) {
    throw new Error(
      `Node '${id}' has a tool with an effect or a read, so its answers are not cached; remove computeCacheKey`,
    );
  }
  return { tools, acts, cacheable };
};

/** What `createLlmWithToolsNode` settles once, for every run of the node. */
interface ToolLoopPlan {
  readonly id: NodeId;
  readonly tools: readonly AnyToolDef[];
  readonly acts: boolean;
  readonly cacheable: boolean;
  readonly settings: () => LlmSettings;
  readonly systemPromptFrom: (prompts: PromptAccess | null) => string;
}

const runToolLoop = async <I, O>(
  config: LlmWithToolsNodeConfig<I, O>,
  { id, tools, acts, cacheable, settings, systemPromptFrom }: ToolLoopPlan,
  input: I,
  ctx: TypedNodeContext<readonly ["llm"]>,
): Promise<Result<O, FrameworkError>> => {
  const system = systemPromptFrom(ctx.prompts);
  const user = config.buildUser(input);
  const cacheKey = cacheable
    ? config.computeCacheKey?.(input) ?? `${config.id}:${stableHash({ user, input })}`
    : null;
  const request: SendWithToolsRequest<O> = {
    system,
    user,
    model: config.model,
    tools,
    schema: config.outputSchema,
    maxIterations: config.maxIterations,
    toolChoice: config.toolChoice,
    nodeId: id,
    ...(config.thinking ? { thinking: config.thinking } : {}),
    ...(config.cache ? { cache: config.cache } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
  return runLlmCallPipeline(
    {
      nodeId: id,
      behaviour: { ...settings(), prompt: computePromptHash(system) },
      outputSchema: config.outputSchema,
      prompts: { system, user },
      cacheKey,
      // A validation retry reruns the whole loop, so it is refused when a tool
      // has an effect. Reads are side-effect-free and may run again.
      disableValidationRetry: config.disableValidationRetry === true || acts,
      promptName: config.promptName,
      cache: config.cache,
    },
    () => ctx.llm.sendWithTools(request, ctx),
    ctx,
  );
};

/**
 * Like `createLlmNode`, but via `sendWithTools` so the model can call tools
 * before answering. When a tool reads or acts outside, the node does not use
 * the Response Cache: a cached answer would skip the read or say something was
 * done without doing it (ADR-0140). A validation retry reruns the whole loop,
 * including tools, so it is disabled when a tool has an effect.
 */
export const createLlmWithToolsNode = <I, O>(
  config: LlmWithToolsNodeConfig<I, O>,
): LlmWithToolsNodeDef<I, O> => {
  const id = nodeId(config.id);
  const { tools, acts, cacheable } = ownTools(config);
  // `prompts` is opt-in (not in `requires`); the registry entry wins when present.
  const systemPromptFrom = (prompts: PromptAccess | null): string =>
    (config.promptName ? prompts?.get(`${config.promptName}-system`) : undefined) ||
    config.system ||
    DEFAULT_SYSTEM_PROMPT;
  const settings = () => llmSettings({
    model: config.model,
    outputSchema: config.outputSchema,
    thinking: config.thinking,
    toolLoop: { tools, toolChoice: config.toolChoice, maxIterations: config.maxIterations },
  });
  return {
    id,
    kind: "llm",
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema,
    requires: ["llm"] as const,
    sideEffects: { kind: "external-call", resource: resourceName(`llm:${config.model}`) },
    confidence: { mode: "none" },
    ...(config.promptName !== undefined && { promptName: config.promptName }),
    llmBehaviour: {
      settings,
      // Only the system prompt is a prompt source here; the user message is input.
      // Without a registry a `promptName` node cannot know whether its entry exists.
      promptHash: (prompts) =>
        config.promptName && prompts === null ? null : computePromptHash(systemPromptFrom(prompts)),
    },
    run: async (input, ctx): Promise<Result<O, FrameworkError>> =>
      config.skipWhen?.(input)
        ? ok(config.skipDefault as O)
        : runToolLoop(config, { id, tools, acts, cacheable, settings, systemPromptFrom }, input, ctx),
  };
};
