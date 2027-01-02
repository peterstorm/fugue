import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import { match } from "ts-pattern";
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
  AnyToolDef,
} from "../types/llm.js";
import type { NodeContext, Tracer } from "../types/node.js";
import type { TokenUsage } from "../types/token-usage.js";
import { sanitizeCount } from "../types/token-usage.js";
import type { ToolCall, ToolDispatchResult } from "./tool-dispatch.js";
import { planPromptCache, type PromptCachePlan } from "./prompt-cache.js";
import { zodToWrittenSchema } from "./zod-schema.js";
import { anthropicOutputFormat } from "./anthropic-output-format.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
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
  validateThinking,
} from "./llm-errors.js";
import { appendSchemaInstruction } from "./schema-instruction.js";
import { createTimeoutSignal } from "./with-timeout.js";
import { parseFinalAnswer, toolUseLoop, type ToolLoopProvider } from "./tool-use-loop.js";

/**
 * Structural interface for the Anthropic SDK client: avoids TypeScript's
 * `#private` incompatibility when the SDK resolves under different module
 * resolution modes (app vs framework workspace).
 */
/** SDK 1.x removed `temperature` from its public type; the API still accepts 1.0 for new models and values for older ones. */
type AnthropicRequestBody = Anthropic.MessageCreateParamsNonStreaming & { readonly temperature?: number };

export interface AnthropicSdkLike {
  messages: {
    create(
      body: AnthropicRequestBody,
      options?: { signal?: AbortSignal | null },
    ): Promise<Anthropic.Message>;
  };
}

const ANTHROPIC_MAX_TOKENS = 16384;

type AnthropicMessage = Anthropic.UserMessageParam | Anthropic.AssistantMessageParam;
type AnthropicResponse = Anthropic.Message;

/** Anthropic needs max_tokens above the thinking budget to leave room for the answer. */
const maxTokensFor = (thinking: LlmRequest<unknown>["thinking"]): number =>
  thinking?.type === "enabled"
    ? Math.max(ANTHROPIC_MAX_TOKENS, thinking.budgetTokens + 1024)
    : ANTHROPIC_MAX_TOKENS;

const thinkingField = (thinking: LlmRequest<unknown>["thinking"]): Pick<CreateParams, "thinking"> =>
  thinking?.type === "enabled"
    ? { thinking: { type: "enabled", budget_tokens: thinking.budgetTokens } }
    : {};

const toolToAnthropicSpec = (tool: AnyToolDef): Anthropic.Tool => {
  const json = zodToWrittenSchema(tool.inputSchema);
  return {
    name: tool.name,
    description: tool.description,
    input_schema: json as Anthropic.Tool["input_schema"],
  };
};

const toolChoiceToAnthropic = (
  choice: SendWithToolsRequest<any>["toolChoice"],
): Anthropic.ToolChoice =>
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

/** Newer models return a thinking block without its text; that is no thinking to report. */
const thinkingOf = (response: AnthropicResponse): string | undefined =>
  response.content.find((b) => b.type === "thinking")?.thinking || undefined;

type TurnOutcome = Awaited<ReturnType<ToolLoopProvider["call"]>>;

type StopFailure = Pick<Extract<FrameworkError, { kind: "node-crash" }>, "message" | "retriability">;

/** The SDK's stop reasons, and those that newer models give and its type does not know. */
type StopReason = Anthropic.StopReason | "model_context_window_exceeded" | "schema_enforcement_failed";

/**
 * The stop reasons that make an answer unusable whatever it contains. A
 * truncated answer (`max_tokens`, at the fixed cap, or a full context window)
 * and a `refusal` reproduce on the identical request;
 * `schema_enforcement_failed` need not.
 */
const stopFailureOf = (stopReason: StopReason | null): StopFailure | undefined =>
  match(stopReason)
    .returnType<StopFailure | undefined>()
    .with("max_tokens", () => ({
      retriability: "non-retriable",
      message: "Anthropic response truncated at its max_tokens cap (stop_reason: max_tokens)",
    }))
    .with("model_context_window_exceeded", () => ({
      retriability: "non-retriable",
      message: "Anthropic response truncated at the end of the context window (stop_reason: model_context_window_exceeded)",
    }))
    .with("refusal", () => ({
      retriability: "non-retriable",
      message: "Anthropic declined to generate a response (stop_reason: refusal)",
    }))
    .with("schema_enforcement_failed", () => ({
      retriability: "retriable",
      message: "Anthropic could not complete the response within its schema (stop_reason: schema_enforcement_failed)",
    }))
    .otherwise(() => undefined);

/** A response whose content is of no use, retriable; the message says what it was instead. */
const unusableContent = (response: AnthropicResponse, nodeId: NodeId, what: string): Result<never, FrameworkError> =>
  err({
    kind: "node-crash",
    retriability: "retriable",
    nodeId,
    message: `Anthropic response contained ${what} (stop_reason: ${response.stop_reason ?? "unknown"}): ${truncateErrorBody(JSON.stringify(response.content))}`,
    usage: anthropicUsage(response.usage),
  });

/**
 * Classify one response. A stop that makes it unusable fails before its content
 * is read, so none of its tool calls run. One with neither tool_use nor text
 * (pause_turn, …) names its stop_reason and stays retriable. The usage rides on
 * every error arm (FR-001).
 */
const toTurnOutcome = (response: AnthropicResponse, nodeId: NodeId): TurnOutcome => {
  const usage = anthropicUsage(response.usage);
  const stopFailure = stopFailureOf(response.stop_reason);
  if (stopFailure !== undefined) return err({ kind: "node-crash", nodeId, usage, ...stopFailure });
  const toolCalls = parseToolCalls(response);
  const textContent = toolCalls.length === 0 ? lastTextBlock(response) : undefined;
  return toolCalls.length === 0 && textContent === undefined
    ? unusableContent(response, nodeId, "no tool_use and no text block")
    : ok({ toolCalls, textContent, ...usage, thinking: thinkingOf(response) });
};

type CreateParams = AnthropicRequestBody;

/**
 * The single-shot request. With a format the API holds the answer to it; without
 * one the system prompt states the schema, as in a tool loop. No tool is forced:
 * current models refuse that (ADR-0141).
 */
const structuredParams = (
  req: LlmRequest<unknown>,
  jsonSchema: Record<string, unknown>,
  format: Anthropic.JSONOutputFormat | undefined,
): CreateParams => ({
  model: req.model,
  max_tokens: maxTokensFor(req.thinking),
  // The per-call user message renders after the system block, so a prefix
  // breakpoint never traps volatile content (rule 3 in `prompt-cache.ts`).
  system: systemParamFor(
    format === undefined ? appendSchemaInstruction(req.system, jsonSchema) : req.system,
    planPromptCache(req.cache),
  ),
  messages: [{ role: "user", content: req.user }],
  ...(format === undefined ? {} : { output_config: { format } }),
  ...thinkingField(req.thinking),
  ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
});

/**
 * What the API said when it refused the output format: the schema is over a
 * complexity limit, which only the API can judge, or the model has no
 * structured outputs. `undefined` for every other error.
 */
const formatRefusalOf = (error: FrameworkError): string | undefined =>
  error.kind === "node-crash" &&
  error.httpStatus === 400 &&
  /schema|output_config|output format|structured output/i.test(error.message)
    ? error.message
    : undefined;

/** Read a single-shot answer. No tools were sent, so an answer is always text. */
const structuredAnswer = <O>(
  response: AnthropicResponse,
  req: LlmRequest<O>,
): Result<LlmResponse<O>, FrameworkError> => {
  const turn = toTurnOutcome(response, req.nodeId);
  if (!turn.ok) return turn;
  const { toolCalls: _, textContent, thinking, ...usage } = turn.value;
  return textContent === undefined
    ? unusableContent(response, req.nodeId, "a tool call instead of a text answer")
    : parseFinalAnswer(textContent, req, usage, thinking);
};

interface CallContext {
  readonly nodeId: NodeId;
  readonly tracer: Tracer | null;
  readonly signal: AbortSignal | undefined;
  /** Per-request timeout override, used to keep a tool-loop turn inside its total deadline. */
  readonly requestTimeoutMs?: number | undefined;
}

export class AnthropicLlmClient implements LlmClient {
  readonly provider: GenAiProvider = "anthropic";
  private readonly requestTimeoutMs: number;

  constructor(private readonly anthropic: AnthropicSdkLike, opts?: { requestTimeoutMs?: number }) {
    this.requestTimeoutMs = opts?.requestTimeoutMs ?? 120_000;
  }

  /** One request: its span, its timeout, and its exceptions as typed errors. */
  private async create(params: CreateParams, call: CallContext): Promise<Result<AnthropicResponse, FrameworkError>> {
    const timeoutMs = call.requestTimeoutMs ?? this.requestTimeoutMs;
    const t = createTimeoutSignal(timeoutMs, call.signal);
    try {
      return ok(await withLlmSpan(
        call.tracer,
        { provider: this.provider, model: params.model, operation: "chat" },
        async () => {
          setLlmRequestAttributes({
            maxTokens: params.max_tokens,
            ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
          });
          const r = await this.anthropic.messages.create(params, { signal: t.signal });
          setLlmUsageAttributes(anthropicUsage(r.usage));
          setLlmResponseAttributes({ model: r.model, id: r.id, finishReasons: r.stop_reason ? [r.stop_reason] : undefined });
          return r;
        },
      ));
    } catch (error) {
      return classifyLlmError(error, call.nodeId, {
        timedOut: t.timedOut(),
        callerAborted: call.signal?.aborted,
        timeoutMs,
        isAbortOverride: isAnthropicAbort,
      });
    } finally {
      t.cleanup();
    }
  }

  async sendStructured<O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> {
    const temperatureError = validateTemperature(req.temperature, req.nodeId);
    if (temperatureError !== null) return temperatureError;
    const thinkingError = validateThinking(req.thinking, req.nodeId);
    if (thinkingError !== null) return thinkingError;
    if (req.thinking?.type === "enabled" && req.temperature !== undefined) {
      return err({
        kind: "validation",
        nodeId: req.nodeId,
        message:
          "temperature cannot be combined with thinking (Anthropic extended thinking rejects the pair) — unset one of them",
      });
    }

    let jsonSchema: ReturnType<typeof zodToWrittenSchema>;
    try {
      jsonSchema = zodToWrittenSchema(req.schema);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }

    const send = (format: Anthropic.JSONOutputFormat | undefined) =>
      this.create(structuredParams(req, jsonSchema, format), {
        nodeId: req.nodeId,
        tracer: req.tracer ?? null,
        signal: req.signal,
      });
    const format = anthropicOutputFormat(jsonSchema);
    let response = await send(format);
    const refusal = response.ok || format === undefined ? undefined : formatRefusalOf(response.error);
    if (refusal !== undefined) {
      logFrameworkWithoutThrowing("warn", "llm.output-format-refused", {
        nodeId: req.nodeId,
        model: req.model,
        message: refusal,
      });
      response = await send(undefined);
    }
    return response.ok ? structuredAnswer(response.value, req) : response;
  }

  /** The wire side of one tool loop: it owns the message history. */
  private toolLoopProvider<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
    plan: {
      readonly writtenSchema: Record<string, unknown>;
      readonly format: Anthropic.JSONOutputFormat | undefined;
      readonly tools: Anthropic.Tool[];
      readonly toolChoice: Anthropic.ToolChoice;
      readonly promptCache: PromptCachePlan;
    },
  ): ToolLoopProvider {
    let offerFormat = plan.format !== undefined;
    const baseFor = (): Omit<CreateParams, "messages"> => ({
      model: req.model,
      max_tokens: maxTokensFor(req.thinking),
      system: systemParamFor(
        offerFormat ? req.system : appendSchemaInstruction(req.system, plan.writtenSchema),
        plan.promptCache,
      ),
      tools: plan.tools,
      tool_choice: plan.toolChoice,
      ...(offerFormat && plan.format !== undefined ? { output_config: { format: plan.format } } : {}),
      ...thinkingField(req.thinking),
    });
    const messages: AnthropicMessage[] = [{ role: "user", content: req.user }];
    const turnCacheControl = plan.promptCache.turnBreakpoint ? cacheControlOf(plan.promptCache) : undefined;
    return {
      call: async (_turn, options) => {
        const timeoutMs = options.remainingMs === undefined
          ? undefined
          : Math.max(1, Math.ceil(options.remainingMs));
        const callCtx: CallContext = {
          nodeId: req.nodeId,
          tracer: ctx.tracer ?? null,
          signal: req.signal ?? ctx.signal,
          ...(timeoutMs === undefined ? {} : { requestTimeoutMs: timeoutMs }),
        };
        const requestParams = (): CreateParams => ({
          ...baseFor(),
          messages: [...withTurnBreakpoint(messages, turnCacheControl)],
        });
        let response = await this.create(requestParams(), callCtx);
        if (!response.ok && offerFormat) {
          const formatRefusal = formatRefusalOf(response.error);
          if (formatRefusal !== undefined) {
            logFrameworkWithoutThrowing("warn", "llm.output-format-refused", {
              nodeId: req.nodeId,
              model: req.model,
              message: formatRefusal,
            });
            offerFormat = false;
            response = await this.create(requestParams(), callCtx);
          }
        }
        if (!response.ok) return response;
        messages.push({ role: "assistant", content: response.value.content });
        return toTurnOutcome(response.value, req.nodeId);
      },
      appendToolResults: (results) => {
        messages.push(buildToolResultMessage(results));
      },
    };
  }

  async sendWithTools<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> {
    const thinkingError = validateThinking(req.thinking, req.nodeId);
    if (thinkingError !== null) return thinkingError;
    const promptCache = planPromptCache(req.cache);
    let writtenSchema: Record<string, unknown>;
    let format: Anthropic.JSONOutputFormat | undefined;
    let tools: Anthropic.Tool[];
    let toolChoice: Anthropic.ToolChoice;
    try {
      writtenSchema = zodToWrittenSchema(req.schema);
      format = anthropicOutputFormat(writtenSchema);
      tools = req.tools.map(toolToAnthropicSpec);
      toolChoice = toolChoiceToAnthropic(req.toolChoice);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }

    return toolUseLoop(
      this.toolLoopProvider(req, ctx, { writtenSchema, format, tools, toolChoice, promptCache }),
      {
        nodeId: req.nodeId,
        model: req.model,
        schema: req.schema,
        tools: req.tools,
        maxIterations: req.maxIterations ?? 10,
        deadlineMs: req.deadlineMs,
        signal: req.signal,
      },
      ctx,
    );
  }
}
