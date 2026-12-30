// OpenAI Responses API types, the body parser and structural guards. The body
// is parsed once against a zod schema; output items are narrowed per variant
// by the guards, and unknown item types are skipped rather than misread.

import type { ToolCall } from "./tool-dispatch.js";
import type { ToolDispatchResult } from "./tool-dispatch.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import { z } from "zod";
import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";

interface FunctionCallBlock {
  readonly type: "function_call";
  readonly id?: string;
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
}

interface OutputTextPart {
  readonly type: "output_text";
  readonly text: string;
}

interface MessageContentPart {
  readonly type: string;
  readonly text?: string;
}

interface MessageBlock {
  readonly type: "message";
  readonly content: readonly MessageContentPart[];
}

interface ReasoningBlock {
  readonly type: "reasoning";
  /** Each part is wire data that nothing has checked. */
  readonly summary: readonly unknown[];
}

export type ResponsesOutputItem =
  | FunctionCallBlock
  | MessageBlock
  | ReasoningBlock
  | { readonly type: string };

interface FunctionCallOutputItem {
  readonly type: "function_call_output";
  readonly call_id: string;
  readonly output: string;
}

/** A conversation item of the Responses API multi-turn loop. */
export type ConversationItem =
  | { readonly role: "developer"; readonly content: string }
  | { readonly role: "user"; readonly content: string }
  | ResponsesOutputItem
  | FunctionCallOutputItem;

/**
 * A token count as the wire reports it. A malformed count must not discard an
 * otherwise good response, so a non-number parses as absent (FR-PC-010).
 * `.optional()` lets the key be left out: `z.unknown()` alone requires it.
 */
const tokenCountSchema = z
  .unknown()
  .transform((count): number | undefined => (typeof count === "number" ? count : undefined))
  .optional();

const responsesUsageSchema = z.object({
  input_tokens: tokenCountSchema,
  output_tokens: tokenCountSchema,
  /** Automatic prefix caching's only surface; `input_tokens` includes `cached_tokens`. */
  input_tokens_details: z.object({ cached_tokens: tokenCountSchema }).nullish(),
});

/**
 * An output item is read only through its `type`. Loose, not stripped: items
 * are echoed back into the conversation verbatim.
 */
const responsesOutputItemSchema = z.looseObject({ type: z.string() });

const responsesApiResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  status: z.string().optional(),
  /** Absent or `null` both mean "no output items"; the API sends either. */
  output: z.array(responsesOutputItemSchema).nullish(),
  usage: responsesUsageSchema.nullish(),
  /** Populated when `status === "failed"` — the API's stated failure reason. */
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).nullish(),
  /** Populated when `status === "incomplete"` — e.g. `{ reason: "max_output_tokens" }`. */
  incomplete_details: z.object({ reason: z.string().optional() }).nullish(),
});

export type ResponsesApiResponse = z.output<typeof responsesApiResponseSchema>;

/**
 * A 200 body that parsed: the `document` decisions read, plus the JSON as
 * received, which diagnostics render (the parse strips unread fields).
 */
export interface ResponsesBody {
  readonly document: ResponsesApiResponse;
  readonly json: unknown;
}

/**
 * Why a 200 body is not a Responses document: `not-json` (a proxy
 * interstitial or HTML error page) or `wrong-shape` (JSON the contract forbids).
 */
export type ResponsesBodyError =
  | { readonly kind: "not-json" }
  | { readonly kind: "wrong-shape"; readonly issues: readonly string[] };

const renderIssue = (issue: z.core.$ZodIssue): string =>
  issue.path.length === 0 ? issue.message : `${issue.path.map(String).join(".")}: ${issue.message}`;

/** A 200 body's text into the Responses document, or why it is not one. */
export const parseResponsesBody = (text: string): Result<ResponsesBody, ResponsesBodyError> => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err({ kind: "not-json" });
  }
  const parsed = responsesApiResponseSchema.safeParse(json);
  return parsed.success
    ? ok({ document: parsed.data, json })
    : err({ kind: "wrong-shape", issues: parsed.error.issues.map(renderIssue) });
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object";

const isFunctionCallBlock = (b: unknown): b is FunctionCallBlock =>
  isObject(b) &&
  b.type === "function_call" &&
  typeof b.call_id === "string" &&
  typeof b.name === "string" &&
  typeof b.arguments === "string";

const isMessageBlock = (b: unknown): b is MessageBlock =>
  isObject(b) && b.type === "message" && Array.isArray(b.content);

const isOutputTextPart = (c: unknown): c is OutputTextPart =>
  isObject(c) && c.type === "output_text" && typeof c.text === "string";

const isReasoningBlock = (b: unknown): b is ReasoningBlock =>
  isObject(b) && b.type === "reasoning" && Array.isArray(b.summary);

export const parseToolCalls = (output: readonly ResponsesOutputItem[]): ToolCall[] => {
  const calls: ToolCall[] = [];
  for (const block of output) {
    if (!isFunctionCallBlock(block)) continue;
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(block.arguments || "{}");
    } catch (parseErr) {
      // Pass the raw string through: the tool's inputSchema rejects it as an
      // is_error `invalid_input` the model can recover from.
      logFrameworkWithoutThrowing(
        "warn",
        `[openai-client] Failed to parse tool-call arguments for '${block.name}': ${parseErr instanceof Error ? parseErr.message : parseErr}`,
      );
      parsedInput = block.arguments;
    }
    calls.push({ id: block.call_id, name: block.name, input: parsedInput });
  }
  return calls;
};

export const buildToolResultItems = (
  results: readonly ToolDispatchResult[],
): Array<FunctionCallOutputItem> =>
  results.map((r) => ({
    type: "function_call_output" as const,
    call_id: r.id,
    output:
      typeof r.content === "string" ? r.content : JSON.stringify(r.content),
  }));

export const extractFinalText = (
  output: readonly ResponsesOutputItem[],
): string | undefined => {
  for (let i = output.length - 1; i >= 0; i--) {
    const block = output[i];
    if (!isMessageBlock(block)) continue;
    const textPart = block.content.find(isOutputTextPart);
    if (textPart) return textPart.text;
  }
  return undefined;
};

export const extractReasoning = (
  output: readonly ResponsesOutputItem[],
): string | undefined => {
  const block = output.find(isReasoningBlock);
  if (!block || block.summary.length === 0) return undefined;
  return block.summary
    .map((part) => (isObject(part) && typeof part.text === "string" ? part.text : ""))
    .join("\n");
};
