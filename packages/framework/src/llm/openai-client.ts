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
import { NO_TOKENS, sanitizeCount } from "../types/token-usage.js";
import { withLlmSpan, setLlmUsageAttributes, setLlmResponseAttributes } from "./spans.js";
import { zodToJsonSchema, withAdditionalPropertiesFalse } from "./zod-schema.js";
import {
  classifyLlmError,
  httpFailureToError,
  schemaConstructionError,
  truncateErrorBody,
  validateTemperature,
} from "./llm-errors.js";
import { createTimeoutSignal } from "./with-timeout.js";
import { toolUseLoop, type ToolLoopProvider } from "./tool-use-loop.js";
import type {
  ResponsesOutputItem,
  ConversationItem,
  ResponsesApiResponse,
  ResponsesBody,
  ResponsesBodyError,
} from "./openai-types.js";
import {
  parseResponsesBody,
  isMessageBlock,
  isOutputTextPart,
  parseToolCalls,
  buildToolResultItems,
  extractFinalText,
  extractReasoning,
} from "./openai-types.js";

const buildJsonSchema = (schema: z.ZodType<any>): Record<string, unknown> => {
  const json = zodToJsonSchema(schema);
  return withAdditionalPropertiesFalse(json);
};

/**
 * Why a POST /responses did not yield a Responses document. Every arm keeps
 * the HTTP status and raw body text; a 200 whose body did not parse says why.
 */
type ResponsesFailure = (
  | { readonly kind: "http-status" }
  | ResponsesBodyError
) & { readonly status: number; readonly bodyText: string };

/**
 * The typed error for a failed POST. All arms take the shared HTTP policy;
 * JSON of the wrong shape also names the mismatch, so it is never mistaken
 * for a proxy interstitial.
 */
const responsesFailureToError = (
  failure: ResponsesFailure,
  nodeId: NodeId,
): Result<never, FrameworkError> =>
  failure.kind === "wrong-shape"
    ? httpFailureToError(
        failure.status,
        failure.bodyText,
        nodeId,
        `body is JSON but not a Responses API document — ${truncateErrorBody(failure.issues.join("; "))}`,
      )
    : httpFailureToError(failure.status, failure.bodyText, nodeId);

/**
 * Normalise a Responses `usage` block into `TokenUsage`. Unlike Anthropic,
 * OpenAI's `input_tokens` already includes cached tokens, so the total passes
 * through unchanged (summing would double-count every cached token).
 *
 * OpenAI exposes no write/read distinction, so `cacheWriteTokens` is 0 rather
 * than a fabricated figure. `cached_tokens` is untrusted JSON, clamped into
 * `[0, tokensIn]`: a read is a share of the prompt, and more would make the
 * uncached remainder negative.
 *
 * @satisfies FR-PC-010 — OpenAI reports `cached_tokens` as `cacheReadTokens`
 */
const openAiUsage = (usage: ResponsesApiResponse["usage"]): TokenUsage => {
  const tokensIn = sanitizeCount(usage?.input_tokens ?? 0);
  const cacheReadTokens = Math.min(
    sanitizeCount(usage?.input_tokens_details?.cached_tokens ?? 0),
    tokensIn,
  );
  return {
    tokensIn,
    tokensOut: sanitizeCount(usage?.output_tokens ?? 0),
    cacheWriteTokens: 0,
    cacheReadTokens,
  };
};

/**
 * The `usage` field for an error arm: present only when the body reports
 * usage, since absent means no attributable tokens (types/errors.ts) and a
 * fabricated `{0, 0}` would make that state representable two ways.
 */
const reportedUsageField = (response: ResponsesApiResponse): { usage?: TokenUsage } =>
  response.usage ? { usage: openAiUsage(response.usage) } : {};

/** A document's output items; an absent `output` is an empty list. */
const outputItemsOf = (response: ResponsesApiResponse): readonly ResponsesOutputItem[] =>
  response.output ?? [];

/** Stamp a parsed document's usage and identity on the active LLM span. */
const recordResponseAttributes = (response: ResponsesApiResponse): void => {
  setLlmUsageAttributes(openAiUsage(response.usage));
  setLlmResponseAttributes({
    model: response.model,
    id: response.id,
    finishReasons: response.status ? [response.status] : undefined,
  });
};

/**
 * Classify a `response.status === "failed"` body by its `error.code`, keeping
 * the provider's stated reason: `rate_limit_exceeded` → transient,
 * `server_error` → retriable node-crash, any other code → non-retriable. The
 * reported usage rides on every arm (FR-001).
 */
function responseFailedError(body: ResponsesBody, nodeId: NodeId): Result<never, FrameworkError> {
  const response = body.document;
  const code = response.error?.code;
  const detail = truncateErrorBody(response.error?.message ?? JSON.stringify(body.json));
  const message = `Responses API failed (response.status: failed${code ? `, error.code: ${code}` : ""}): ${detail}`;
  const usage = reportedUsageField(response);
  if (code === "rate_limit_exceeded") {
    return err({ kind: "transient", nodeId, message, ...usage });
  }
  const retriability = code === "server_error" ? ("retriable" as const) : ("non-retriable" as const);
  return err({ kind: "node-crash", retriability, nodeId, message, ...usage });
}

/**
 * Annotation for `incomplete` messages, naming `incomplete_details.reason`
 * when present (`max_output_tokens` vs `content_filter`).
 */
const incompleteDetail = (response: ResponsesApiResponse): string =>
  `response.status: incomplete${
    response.incomplete_details?.reason ? `, reason: ${response.incomplete_details.reason}` : ""
  }`;

const toolToOpenAiSpec = (tool: ToolDef<any, any>): Record<string, unknown> => ({
  type: "function",
  name: tool.name,
  description: tool.description,
  parameters: buildJsonSchema(tool.inputSchema as z.ZodType<any>),
  strict: false,
});

const toolChoiceToOpenAi = (
  choice: SendWithToolsRequest<any>["toolChoice"],
): string =>
  match(choice)
    .with("any", () => "required")
    .with("none", () => "none")
    .with("auto", undefined, () => "auto")
    .exhaustive();

/** The `text.format` and `reasoning` body fields both send paths share. */
const structuredOutputFields = (
  schema: Record<string, unknown>,
  thinking: LlmRequest<unknown>["thinking"],
): Record<string, unknown> => ({
  text: { format: { type: "json_schema", name: "structured_output", strict: true, schema } },
  ...(thinking?.type === "enabled" ? { reasoning: { effort: "high", summary: "auto" } } : {}),
});

type TurnOutcome = Awaited<ReturnType<ToolLoopProvider["call"]>>;

/**
 * Classify one tool-loop turn. `failed` is classified by its error code.
 * `incomplete` (truncated or filtered; the tool calls are unreliable) is
 * non-retriable: `max_output_tokens` reproduces, and `content_filter` signals
 * a policy response not worth the retry budget. A residual status with
 * neither tool calls nor text (cancelled, queued, …) names its status instead
 * of reaching the loop's context-free "no text content" arm, and stays
 * retriable.
 */
const toTurnOutcome = (body: ResponsesBody, nodeId: NodeId): TurnOutcome => {
  const response = body.document;
  const output = outputItemsOf(response);
  if (response.status === "failed") return responseFailedError(body, nodeId);
  if (response.status === "incomplete") {
    return err({
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId,
      message: `Responses API returned an incomplete (truncated) response (${incompleteDetail(response)}): ${truncateErrorBody(JSON.stringify(body.json))}`,
      ...reportedUsageField(response),
    });
  }
  const toolCalls = parseToolCalls(output);
  const textContent = toolCalls.length === 0 ? extractFinalText(output) : undefined;
  if (toolCalls.length === 0 && textContent === undefined) {
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId,
      message: `Responses API returned no tool calls and no text output (response.status: ${response.status ?? "unknown"}): ${truncateErrorBody(JSON.stringify(body.json))}`,
      ...reportedUsageField(response),
    });
  }
  return ok({
    toolCalls,
    textContent,
    ...openAiUsage(response.usage),
    thinking: extractReasoning(output),
  });
};

/** Constructor options for {@link OpenAILlmClient}. */
export interface OpenAILlmClientOpts {
  /** Sent as the Authorization header for OpenAI, the `api-key` header for Azure. */
  readonly apiKey: string;
  /**
   * Base URL of the OpenAI-compatible endpoint, without a trailing `/responses`
   * segment. Examples:
   *   - OpenAI: `"https://api.openai.com/v1"`
   *   - Azure:  `"https://my-resource.openai.azure.com/openai/deployments/<deployment>"`
   * Azure deployments require `apiVersion`.
   */
  readonly baseUrl: string;
  /** Azure-only: when set, the request URL uses `api-version=` and `api-key` auth. */
  readonly apiVersion?: string;
  /** Default 120s. */
  readonly requestTimeoutMs?: number;
  /** Overrides the model in every request body (Azure deployments route to a single model). */
  readonly modelOverride?: string;
}

/**
 * OpenAI LLM client using the Responses API (`POST {baseUrl}/responses`;
 * Azure: `{base}/openai/responses?api-version=…` — see `buildRequestConfig`).
 *
 * Validated against gpt-4o-mini and gpt-5-mini. Other OpenAI models work but
 * require a `PRICE_TABLE` entry in `llm/cost.ts` for cost attribution to fire.
 */
export class OpenAILlmClient implements LlmClient {
  readonly provider: GenAiProvider;
  private readonly requestTimeoutMs: number;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  /** Azure or OpenAI, decided once: the request's URL and auth and the span's provider both read it. */
  private readonly deployment: { readonly kind: "azure"; readonly apiVersion: string } | { readonly kind: "openai" };
  private readonly modelOverride: string | undefined;

  constructor(opts: OpenAILlmClientOpts) {
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 120_000;
    this.baseUrl = opts.baseUrl;
    this.apiKey = opts.apiKey;
    this.deployment = opts.apiVersion ? { kind: "azure", apiVersion: opts.apiVersion } : { kind: "openai" };
    this.modelOverride = opts.modelOverride;
    this.provider = this.deployment.kind === "azure" ? "azure.ai.openai" : "openai";
  }

  private buildRequestConfig(): { url: string; headers: Record<string, string> } {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let url: string;
    if (this.deployment.kind === "azure") {
      const base = this.baseUrl.replace(/\/openai(\/deployments\/[^/]+)?$/, "");
      url = `${base}/openai/responses?api-version=${this.deployment.apiVersion}`;
      headers["api-key"] = this.apiKey;
    } else {
      url = `${this.baseUrl}/responses`;
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
    return { url, headers };
  }

  private async postResponses(
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<Result<ResponsesBody, ResponsesFailure>> {
    const { url, headers } = this.buildRequestConfig();
    const t = createTimeoutSignal(this.requestTimeoutMs, signal);

    let httpRes: Response;
    let text: string;
    try {
      httpRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: t.signal,
      });
      // Inside the timeout: a body that stalls after its headers is bounded too.
      text = await httpRes.text();
    } catch (e) {
      // Timeout and caller cancellation both surface as AbortError; tag the
      // timeout (unless the caller also aborted) so it classifies as transient.
      if (e instanceof Error && e.name === "AbortError" && t.timedOut() && !signal?.aborted) {
        throw new Error(`request timed out after ${this.requestTimeoutMs}ms`, { cause: "timeout" });
      }
      throw e;
    } finally {
      t.cleanup();
    }

    if (!httpRes.ok) {
      return err({ kind: "http-status", status: httpRes.status, bodyText: text });
    }
    // A 200 body is untrusted until parsed; "not JSON" (a proxy interstitial)
    // stays distinct from "JSON of the wrong shape".
    const parsed = parseResponsesBody(text);
    return parsed.ok
      ? parsed
      : err({ ...parsed.error, status: httpRes.status, bodyText: text });
  }

  async sendStructured<O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> {
    let schema: Record<string, unknown>;
    try {
      schema = buildJsonSchema(req.schema as z.ZodType<any>);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }

    const temperatureError = validateTemperature(req.temperature, req.nodeId);
    if (temperatureError !== null) return temperatureError;

    // Reasoning models reject `temperature` alongside `reasoning` with an
    // opaque HTTP 400; never silently drop the caller's temperature.
    if (req.thinking?.type === "enabled" && req.temperature !== undefined) {
      return err({
        kind: "validation",
        nodeId: req.nodeId,
        message:
          "temperature cannot be combined with thinking (OpenAI reasoning models reject the pair) — unset one of them",
      });
    }

    try {
      const body: Record<string, unknown> = {
        model: this.modelOverride ?? req.model,
        input: [
          { role: "developer", content: req.system },
          { role: "user", content: req.user },
        ],
        ...structuredOutputFields(schema, req.thinking),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      };

      const httpResult = await withLlmSpan(
        req.tracer ?? null,
        { provider: this.provider, model: this.modelOverride ?? req.model, operation: "chat" },
        async () => {
          const r = await this.postResponses(body, req.signal);
          if (r.ok) recordResponseAttributes(r.value.document);
          return r;
        },
      );
      if (!httpResult.ok) return responsesFailureToError(httpResult.error, req.nodeId);
      const responseBody = httpResult.value;
      const response = responseBody.document;
      const output = outputItemsOf(response);

      if (response.status === "failed") return responseFailedError(responseBody, req.nodeId);

      // `incomplete` (truncated or filtered) is non-retriable on every arm
      // below, for the reasons on `toTurnOutcome`.
      const truncated = response.status === "incomplete";
      const retriability = truncated ? ("non-retriable" as const) : ("retriable" as const);
      const reportedUsage = reportedUsageField(response);

      const messageBlock = output.find(isMessageBlock);
      const textPart = messageBlock?.content.find(isOutputTextPart);
      const rawText = textPart?.text ?? "";

      if (!rawText) {
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Responses API returned no text output (response.status: ${response.status ?? "unknown"}): ${truncateErrorBody(JSON.stringify(responseBody.json))}`,
          ...reportedUsage,
        });
      }

      let raw: unknown;
      try {
        raw = JSON.parse(rawText);
      } catch (parseErr) {
        const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Not valid JSON (${parseMsg})${truncated ? ` (${incompleteDetail(response)})` : ""}: ${rawText.slice(0, 200)}`,
          ...reportedUsage,
        });
      }

      const parsed = req.schema.safeParse(raw);
      if (!parsed.success) {
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Schema validation failed${truncated ? ` (${incompleteDetail(response)})` : ""}: ${parsed.error.message}`,
          ...reportedUsage,
        });
      }

      return ok({
        output: parsed.data as O,
        ...(reportedUsage.usage ?? NO_TOKENS),
        thinking: extractReasoning(output),
        rawText,
      });
    } catch (error) {
      return classifyLlmError(error, req.nodeId, {
        timeoutMs: this.requestTimeoutMs,
        callerAborted: req.signal?.aborted,
      });
    }
  }

  async sendWithTools<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> {
    let finalSchema: Record<string, unknown>;
    let toolSpecs: Record<string, unknown>[];
    try {
      finalSchema = buildJsonSchema(req.schema as z.ZodType<any>);
      toolSpecs = req.tools.map(toolToOpenAiSpec);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }
    const toolChoice = toolChoiceToOpenAi(req.toolChoice);

    const conversation: ConversationItem[] = [
      { role: "developer", content: req.system },
      { role: "user", content: req.user },
    ];

    const provider: ToolLoopProvider = {
      call: async () => {
        const body: Record<string, unknown> = {
          model: this.modelOverride ?? req.model,
          input: conversation,
          tools: toolSpecs,
          tool_choice: toolChoice,
          ...structuredOutputFields(finalSchema, req.thinking),
        };

        let httpResult: Awaited<ReturnType<typeof this.postResponses>>;
        try {
          httpResult = await withLlmSpan(
            ctx.tracer ?? null,
            { provider: this.provider, model: this.modelOverride ?? req.model, operation: "chat" },
            async () => {
              const r = await this.postResponses(body, req.signal ?? ctx.signal);
              if (r.ok) recordResponseAttributes(r.value.document);
              return r;
            },
          );
        } catch (error) {
          return classifyLlmError(error, req.nodeId, {
            timeoutMs: this.requestTimeoutMs,
            callerAborted: (req.signal ?? ctx.signal)?.aborted,
          });
        }
        if (!httpResult.ok) return responsesFailureToError(httpResult.error, req.nodeId);

        // Classify first: only a successful turn's output enters the transcript.
        const outcome = toTurnOutcome(httpResult.value, req.nodeId);
        if (outcome.ok) for (const item of outputItemsOf(httpResult.value.document)) conversation.push(item);
        return outcome;
      },
      appendToolResults: (results) => {
        for (const item of buildToolResultItems(results)) conversation.push(item);
      },
    };

    return toolUseLoop(provider, {
      nodeId: req.nodeId,
      model: this.modelOverride ?? req.model,
      schema: req.schema,
      tools: req.tools,
      maxIterations: req.maxIterations ?? 10,
      deadlineMs: req.deadlineMs,
      signal: req.signal,
    }, ctx);
  }
}
