import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { Tracer } from "../types/node.js";
import { fwLogger } from "../logger.js";
import {
  AI_TOOL_IDEMPOTENCY_KEY,
  AI_TOOL_SIDE_EFFECTS_KIND,
  AI_TOOL_SIDE_EFFECTS_RESOURCE,
  ERROR_TYPE,
  GEN_AI_OPERATION_NAME,
  GEN_AI_REQUEST_MAX_TOKENS,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_REQUEST_TEMPERATURE,
  GEN_AI_REQUEST_TOP_P,
  GEN_AI_RESPONSE_FINISH_REASONS,
  GEN_AI_RESPONSE_ID,
  GEN_AI_RESPONSE_MODEL,
  GEN_AI_TOOL_CALL_ARGUMENTS,
  GEN_AI_TOOL_CALL_ID,
  GEN_AI_TOOL_CALL_RESULT,
  GEN_AI_TOOL_NAME,
  GEN_AI_TOOL_TYPE,
  GEN_AI_USAGE_CACHE_READ_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_TOKENS,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  genAiProviderAttributes,
  type GenAiProviderName,
} from "../tracing/semantic-conventions.js";
import type { ToolSideEffects } from "../types/side-effects.js";
import type { TokenUsage } from "../types/token-usage.js";

export interface LlmSpanMeta {
  /** A client's `GenAiProvider`, or a test double's own name. */
  readonly provider: GenAiProviderName;
  readonly model: string;
  readonly operation: "chat" | "completion" | "embedding";
}

export interface ToolSpanMeta {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly toolType?: string;
  /** The model that requested this tool call (for attribution). */
  readonly model?: string | undefined;
}

const setLlmAttributes = (meta: LlmSpanMeta): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  span.setAttribute(GEN_AI_OPERATION_NAME, meta.operation);
  span.setAttributes(genAiProviderAttributes(meta.provider));
  span.setAttribute(GEN_AI_REQUEST_MODEL, meta.model);
};

const setToolAttributes = (meta: ToolSpanMeta): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  span.setAttribute(GEN_AI_OPERATION_NAME, "execute_tool");
  span.setAttribute(GEN_AI_TOOL_NAME, meta.toolName);
  span.setAttribute(GEN_AI_TOOL_CALL_ID, meta.toolCallId);
  span.setAttribute(GEN_AI_TOOL_TYPE, meta.toolType ?? "function");
  if (meta.model) span.setAttribute(GEN_AI_REQUEST_MODEL, meta.model);
};

/**
 * Wrap an LLM call in a `CHAT_MODEL` span named `<operation> <model>`, with
 * GenAI semantic-convention attributes.
 */
export async function withLlmSpan<T>(
  tracer: Tracer | null | undefined,
  meta: LlmSpanMeta,
  fn: () => Promise<T>,
): Promise<T> {
  if (!tracer) {
    setLlmAttributes(meta);
    return fn();
  }
  return tracer.withSpan(`${meta.operation} ${meta.model}`, "CHAT_MODEL", async () => {
    setLlmAttributes(meta);
    return fn();
  });
}

/** Wrap a tool dispatch in a `TOOL` span with GenAI semantic-convention attributes. */
export async function withToolSpan<T>(
  tracer: Tracer | null | undefined,
  meta: ToolSpanMeta,
  fn: () => Promise<T>,
): Promise<T> {
  if (!tracer) {
    setToolAttributes(meta);
    return fn();
  }
  return tracer.withSpan(`execute_tool ${meta.toolName}`, "TOOL", async () => {
    setToolAttributes(meta);
    return fn();
  });
}

/** Set what a tool does outside, and its scoped key, on the active tool span; the key matches the receiving system's log. */
export const setToolEffectAttributes = (
  { kind, resource }: ToolSideEffects<never>,
  idempotencyKey: string | undefined,
): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  span.setAttribute(AI_TOOL_SIDE_EFFECTS_KIND, kind);
  if (resource !== undefined) span.setAttribute(AI_TOOL_SIDE_EFFECTS_RESOURCE, resource);
  if (idempotencyKey !== undefined) span.setAttribute(AI_TOOL_IDEMPOTENCY_KEY, idempotencyKey);
};

/**
 * Set token-usage attributes on the active LLM span. The cache attributes are
 * emitted even as zeroes: "calls where caching did nothing" needs them present,
 * and an absent attribute is indistinguishable from an old exporter.
 */
export const setLlmUsageAttributes = (usage: TokenUsage): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  span.setAttribute(GEN_AI_USAGE_INPUT_TOKENS, usage.tokensIn);
  span.setAttribute(GEN_AI_USAGE_OUTPUT_TOKENS, usage.tokensOut);
  span.setAttribute(GEN_AI_USAGE_CACHE_WRITE_TOKENS, usage.cacheWriteTokens);
  span.setAttribute(GEN_AI_USAGE_CACHE_READ_TOKENS, usage.cacheReadTokens);
};

export interface LlmRequestParams {
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
}

/** Set OTel GenAI request-parameter attributes on the currently-active LLM span. */
export const setLlmRequestAttributes = (params: LlmRequestParams): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  if (params.temperature !== undefined)
    span.setAttribute(GEN_AI_REQUEST_TEMPERATURE, params.temperature);
  if (params.topP !== undefined) span.setAttribute(GEN_AI_REQUEST_TOP_P, params.topP);
  if (params.maxTokens !== undefined)
    span.setAttribute(GEN_AI_REQUEST_MAX_TOKENS, params.maxTokens);
};

export interface LlmResponseMeta {
  readonly model?: string | undefined;
  readonly id?: string | undefined;
  readonly finishReasons?: ReadonlyArray<string> | undefined;
}

/** Set OTel GenAI response attributes on the currently-active LLM span. */
export const setLlmResponseAttributes = (meta: LlmResponseMeta): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  if (meta.model) span.setAttribute(GEN_AI_RESPONSE_MODEL, meta.model);
  if (meta.id) span.setAttribute(GEN_AI_RESPONSE_ID, meta.id);
  if (meta.finishReasons && meta.finishReasons.length > 0) {
    span.setAttribute(GEN_AI_RESPONSE_FINISH_REASONS, [...meta.finishReasons]);
  }
};

/** @internal Exported for testing. */
export const MAX_TOOL_IO_BYTES = 8192;

/** @internal Exported for testing. */
export const stringifyOrTruncate = (value: unknown): string => {
  let s: string;
  try {
    s = JSON.stringify(value) ?? "";
  } catch (e) {
    fwLogger().debug(
      `[spans] stringifyOrTruncate failed for ${typeof value}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return JSON.stringify({ unserializable: true, type: typeof value });
  }
  if (s.length > MAX_TOOL_IO_BYTES) {
    return JSON.stringify({ truncated: s.length });
  }
  return s;
};

/**
 * Set tool I/O attributes (`gen_ai.tool.call.arguments` / `.result`) on the
 * active TOOL span; errors set `error.type` and an ERROR status.
 */
export const setToolIoAttributes = (
  input: unknown,
  output: unknown,
  isError: boolean,
): void => {
  const span = trace.getActiveSpan();
  if (!span) return;
  span.setAttribute(GEN_AI_TOOL_CALL_ARGUMENTS, stringifyOrTruncate(input));
  span.setAttribute(GEN_AI_TOOL_CALL_RESULT, stringifyOrTruncate(output));
  if (isError) {
    span.setAttribute(ERROR_TYPE, "tool_execution_error");
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
};
