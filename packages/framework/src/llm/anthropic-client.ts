import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import { match } from "ts-pattern";
import { z } from "zod";
import { ok, err } from "../types/result.js";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type {
  GenAiProvider,
  LlmClient,
  LlmRequest,
  LlmResponse,
  SendWithToolsRequest,
  ToolDef,
} from "../types/llm.js";
import type { NodeContext } from "../types/node.js";
import type { TokenUsage } from "../types/token-usage.js";
import { sanitizeCount } from "../types/token-usage.js";
import type { ToolCall, ToolDispatchResult } from "./tool-dispatch.js";
import { planPromptCache, type PromptCachePlan } from "./prompt-cache.js";
import { zodToJsonSchema } from "./zod-schema.js";
import {
  withLlmSpan,
  setLlmUsageAttributes,
  setLlmRequestAttributes,
  setLlmResponseAttributes,
} from "./spans.js";
import {
  classifyLlmError,
  schemaConstructionError,
  truncateErrorBody,
  validateTemperature,
} from "./llm-errors.js";
import { createTimeoutSignal } from "./with-timeout.js";
import { toolUseLoop, type ToolLoopProvider } from "./tool-use-loop.js";

/**
 * Structural interface for the Anthropic SDK client: avoids TypeScript's
 * `#private` incompatibility when the SDK resolves under different module
 * resolution modes (app vs framework workspace).
 */
export interface AnthropicSdkLike {
  messages: {
    create(
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal | null },
    ): Promise<Anthropic.Message>;
  };
}

const ANTHROPIC_MAX_TOKENS = 16384;

type AnthropicMessage = Anthropic.MessageParam;
type AnthropicResponse = Anthropic.Message;

/** Append a JSON-Schema instruction to the system prompt so free-form text replies can be parsed. */
const appendSchemaInstruction = (system: string, schema: z.ZodType<any>): string => {
  const json = zodToJsonSchema(schema);
  return `${system}\n\nWhen you have the final answer, respond with ONLY a JSON object matching this schema (no prose, no code fences):\n${JSON.stringify(json)}`;
};

const toolToAnthropicSpec = (tool: ToolDef<any, any>): Anthropic.Tool => {
  const json = zodToJsonSchema(tool.inputSchema);
  return {
    name: tool.name,
    description: tool.description,
    input_schema: json as Anthropic.Tool["input_schema"],
  };
};

const toolChoiceToAnthropic = (
  choice: SendWithToolsRequest<any>["toolChoice"],
): Anthropic.ToolChoice | undefined =>
  match(choice)
    .with("any", () => ({ type: "any" }) as const)
    .with("none", () => ({ type: "none" }) as const)
    .with("auto", undefined, () => ({ type: "auto" }) as const)
    .exhaustive();

/**
 * The `cache_control` value a plan's breakpoints carry, or `undefined` when the
 * plan emits none. 5 minutes is the provider default, expressed by omitting
 * `ttl` (sending it would be a different request body for no benefit).
 */
const cacheControlOf = (plan: PromptCachePlan): Anthropic.CacheControlEphemeral | undefined =>
  match(plan.ttl)
    .with(null, () => undefined)
    .with("5m", () => ({ type: "ephemeral" }) as const)
    .with("1h", () => ({ type: "ephemeral", ttl: "1h" }) as const)
    .exhaustive();

/**
 * Render the system prompt, carrying the prefix breakpoint when the plan asks
 * for one. Without caching it stays a bare string, byte-identical to an
 * uncached request (FR-PC-004). With caching it becomes one text block; the
 * provider renders `tools → system → messages`, so that breakpoint caches the
 * tool specs too (FR-PC-002).
 */
const systemParamFor = (
  system: string,
  plan: PromptCachePlan,
): NonNullable<Anthropic.MessageCreateParams["system"]> => {
  const cacheControl = plan.systemBreakpoint ? cacheControlOf(plan) : undefined;
  return cacheControl === undefined
    ? system
    : [{ type: "text", text: system, cache_control: cacheControl }];
};

/**
 * Normalise an Anthropic `usage` block into `TokenUsage`. Anthropic reports
 * `input_tokens` as the uncached remainder, cached tokens separately; summing
 * all three keeps `tokensIn` the complete prompt count across providers
 * (FR-PC-005). Each component is sanitized before summing: the values are
 * decoded JSON whatever the SDK types say.
 */
const anthropicUsage = (usage: AnthropicResponse["usage"]): TokenUsage => {
  const cacheWriteTokens = sanitizeCount(usage.cache_creation_input_tokens ?? 0);
  const cacheReadTokens = sanitizeCount(usage.cache_read_input_tokens ?? 0);
  return {
    tokensIn: sanitizeCount(usage.input_tokens) + cacheWriteTokens + cacheReadTokens,
    tokensOut: sanitizeCount(usage.output_tokens),
    cacheWriteTokens,
    cacheReadTokens,
  };
};

/**
 * Render the message history with a rolling breakpoint on its final content
 * block, for a `conversation` plan. Applied to a copy on the way to the wire:
 * the accumulated history never carries `cache_control`, so the breakpoint
 * rolls without a strip step and exactly one is emitted (FR-PC-003, INV-PC-5).
 */
const withTurnBreakpoint = (
  messages: readonly AnthropicMessage[],
  cacheControl: Anthropic.CacheControlEphemeral | undefined,
): readonly AnthropicMessage[] => {
  if (cacheControl === undefined) return messages;
  const lastMessage = messages[messages.length - 1];
  if (lastMessage === undefined) return messages;

  // A bare-string content is the first user turn; promote it to a single text
  // block so the breakpoint has somewhere to attach.
  const blocks: Anthropic.ContentBlockParam[] =
    typeof lastMessage.content === "string"
      ? [{ type: "text", text: lastMessage.content }]
      : [...lastMessage.content];

  const lastBlock = blocks[blocks.length - 1];
  // No block (empty content) or a thinking block (the provider rejects
  // `cache_control` on thinking/redacted_thinking): skip the turn annotation.
  // The system-prefix breakpoint still stands, and a chain that never forms
  // surfaces as an inert policy (FR-PC-009) rather than a 400.
  if (
    lastBlock === undefined ||
    lastBlock.type === "thinking" ||
    lastBlock.type === "redacted_thinking"
  ) {
    return messages;
  }

  blocks[blocks.length - 1] = { ...lastBlock, cache_control: cacheControl };
  return [...messages.slice(0, -1), { ...lastMessage, content: blocks }];
};

const parseToolCalls = (response: AnthropicResponse): ToolCall[] =>
  response.content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, input: b.input }));

const buildToolResultMessage = (
  results: readonly ToolDispatchResult[],
): AnthropicMessage => ({
  role: "user",
  content: results.map((r) => ({
    type: "tool_result",
    tool_use_id: r.id,
    content: typeof r.content === "string" ? r.content : JSON.stringify(r.content),
    is_error: r.isError,
  })),
});

const lastTextBlock = (response: AnthropicResponse): string | undefined => {
  for (let i = response.content.length - 1; i >= 0; i--) {
    const block = response.content[i];
    if (block?.type === "text") return block.text;
  }
  return undefined;
};

/** Anthropic's SDK throws `APIUserAbortError`, not a standard `AbortError`. */
const isAnthropicAbort = (e: unknown): boolean =>
  e instanceof APIUserAbortError;

const thinkingOf = (response: AnthropicResponse): string | undefined => {
  const block = response.content.find((b) => b.type === "thinking");
  return block?.type === "thinking" ? block.thinking : undefined;
};

type TurnOutcome = Awaited<ReturnType<ToolLoopProvider["call"]>>;

/**
 * `max_tokens` (truncated at the fixed cap) and `refusal` reproduce on the
 * identical request, so a failure they cause is non-retriable; every other
 * stop_reason is retriable.
 */
const isDeterministicStop = (response: AnthropicResponse): boolean =>
  response.stop_reason === "max_tokens" || response.stop_reason === "refusal";

/**
 * Classify one tool-loop turn. A deterministic stop (`isDeterministicStop`)
 * fails non-retriable with a message naming its stop_reason. A turn with
 * neither tool_use nor text (pause_turn, …) names its stop_reason instead of
 * reaching the loop's context-free "no text content" arm; it stays retriable.
 * The turn's usage rides on every error arm (FR-001).
 */
const toTurnOutcome = (response: AnthropicResponse, nodeId: NodeId): TurnOutcome => {
  const usage = anthropicUsage(response.usage);
  if (isDeterministicStop(response)) {
    const message = response.stop_reason === "max_tokens"
      ? `Anthropic response truncated at the ${ANTHROPIC_MAX_TOKENS}-token cap (stop_reason: max_tokens)`
      : `Anthropic declined to generate a response (stop_reason: refusal)`;
    return err({ kind: "node-crash", retriability: "non-retriable", nodeId, message, usage });
  }
  const toolCalls = parseToolCalls(response);
  const textContent = toolCalls.length === 0 ? lastTextBlock(response) : undefined;
  if (toolCalls.length === 0 && textContent === undefined) {
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId,
      message: `Anthropic response contained no tool_use and no text block (stop_reason: ${response.stop_reason ?? "unknown"}): ${truncateErrorBody(JSON.stringify(response.content))}`,
      usage,
    });
  }
  return ok({ toolCalls, textContent, ...usage, thinking: thinkingOf(response) });
};

export class AnthropicLlmClient implements LlmClient {
  readonly provider: GenAiProvider = "anthropic";
  private readonly requestTimeoutMs: number;

  constructor(private readonly anthropic: AnthropicSdkLike, opts?: { requestTimeoutMs?: number }) {
    this.requestTimeoutMs = opts?.requestTimeoutMs ?? 120_000;
  }

  async sendStructured<O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> {
    const temperatureError = validateTemperature(req.temperature, req.nodeId);
    if (temperatureError !== null) return temperatureError;

    let jsonSchema: ReturnType<typeof zodToJsonSchema>;
    try {
      jsonSchema = zodToJsonSchema(req.schema);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }

    const t = createTimeoutSignal(this.requestTimeoutMs, req.signal);

    try {
      const toolDef = {
        name: "structured_output",
        description: "Return the structured output",
        input_schema: jsonSchema as Anthropic.Tool["input_schema"],
      };

      // The per-call user message renders after the system block, so a prefix
      // breakpoint never traps volatile content (rule 3 in `prompt-cache.ts`).
      const plan = planPromptCache(req.cache);

      const params: Anthropic.MessageCreateParamsNonStreaming = {
        model: req.model,
        max_tokens: ANTHROPIC_MAX_TOKENS,
        system: systemParamFor(req.system, plan),
        messages: [{ role: "user", content: req.user }],
        tools: [toolDef],
        tool_choice: { type: "tool", name: "structured_output" },
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      };

      const response = await withLlmSpan(
        req.tracer ?? null,
        { provider: this.provider, model: req.model, operation: "chat" },
        async () => {
          const r = await this.anthropic.messages.create(params, { signal: t.signal });
          setLlmUsageAttributes(anthropicUsage(r.usage));
          setLlmResponseAttributes({ model: r.model, id: r.id });
          return r;
        },
      );

      const retriability = isDeterministicStop(response) ? ("non-retriable" as const) : ("retriable" as const);

      // Usage rides on both error arms below (FR-001, FR-PC-006).
      const usage = anthropicUsage(response.usage);

      const toolUseBlock = response.content.find((b) => b.type === "tool_use");
      if (!toolUseBlock || toolUseBlock.type !== "tool_use") {
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Anthropic response did not contain a tool_use block (stop_reason: ${response.stop_reason ?? "unknown"}): ${truncateErrorBody(JSON.stringify(response.content))}`,
          usage,
        });
      }

      const parsed = req.schema.safeParse(toolUseBlock.input);
      if (!parsed.success) {
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Schema validation failed (stop_reason: ${response.stop_reason ?? "unknown"}): ${parsed.error.message}`,
          usage,
        });
      }

      return ok({
        output: parsed.data as O,
        ...usage,
        thinking: thinkingOf(response),
        rawText: JSON.stringify(toolUseBlock.input),
      });
    } catch (error) {
      return classifyLlmError(error, req.nodeId, {
        timedOut: t.timedOut(),
        callerAborted: req.signal?.aborted,
        timeoutMs: this.requestTimeoutMs,
        isAbortOverride: isAnthropicAbort,
      });
    } finally {
      t.cleanup();
    }
  }

  async sendWithTools<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> {
    let system: string;
    let toolSpecs: Anthropic.Tool[];
    try {
      system = appendSchemaInstruction(req.system, req.schema as z.ZodType<any>);
      toolSpecs = req.tools.map(toolToAnthropicSpec);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }
    const toolChoice = toolChoiceToAnthropic(req.toolChoice);
    const messages: AnthropicMessage[] = [{ role: "user", content: req.user }];
    const plan = planPromptCache(req.cache);
    const systemParam = systemParamFor(system, plan);
    const turnCacheControl = plan.turnBreakpoint ? cacheControlOf(plan) : undefined;

    const createTurn = (signal: AbortSignal): Promise<AnthropicResponse> =>
      withLlmSpan(
        ctx.tracer ?? null,
        { provider: this.provider, model: req.model, operation: "chat" },
        async () => {
          setLlmRequestAttributes({ maxTokens: ANTHROPIC_MAX_TOKENS });
          const r = await this.anthropic.messages.create(
            {
              model: req.model,
              max_tokens: ANTHROPIC_MAX_TOKENS,
              system: systemParam,
              messages: [...withTurnBreakpoint(messages, turnCacheControl)],
              tools: toolSpecs,
              ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
            },
            { signal },
          );
          setLlmUsageAttributes(anthropicUsage(r.usage));
          setLlmResponseAttributes({ model: r.model, id: r.id, finishReasons: r.stop_reason ? [r.stop_reason] : undefined });
          return r;
        },
      );

    const provider: ToolLoopProvider = {
      call: async () => {
        const turnCallerSignal = req.signal ?? ctx.signal;
        const t = createTimeoutSignal(this.requestTimeoutMs, turnCallerSignal);
        let response: AnthropicResponse;
        try {
          response = await createTurn(t.signal);
        } catch (e) {
          return classifyLlmError(e, req.nodeId, {
            timedOut: t.timedOut(),
            callerAborted: turnCallerSignal?.aborted,
            timeoutMs: this.requestTimeoutMs,
            isAbortOverride: isAnthropicAbort,
          });
        } finally {
          t.cleanup();
        }
        messages.push({ role: "assistant", content: response.content });
        return toTurnOutcome(response, req.nodeId);
      },
      appendToolResults: (results) => {
        messages.push(buildToolResultMessage(results));
      },
    };

    return toolUseLoop(provider, {
      nodeId: req.nodeId,
      model: req.model,
      schema: req.schema,
      tools: req.tools,
      maxIterations: req.maxIterations ?? 10,
      deadlineMs: req.deadlineMs,
      signal: req.signal,
    }, ctx);
  }
}
