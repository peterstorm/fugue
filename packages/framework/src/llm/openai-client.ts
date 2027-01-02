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
  AnyToolDef,
} from "../types/llm.js";
import type { NodeContext, Tracer } from "../types/node.js";
import type { TokenUsage } from "../types/token-usage.js";
import { sanitizeCount } from "../types/token-usage.js";
import { withLlmSpan, setLlmUsageAttributes, setLlmResponseAttributes } from "./spans.js";
import { zodToWrittenSchema, withAdditionalPropertiesFalse } from "./zod-schema.js";
import {
  classifyLlmError,
  httpFailureToError,
  schemaConstructionError,
  truncateErrorBody,
  validateTemperature,
  validateThinking,
} from "./llm-errors.js";
import { createTimeoutSignal } from "./with-timeout.js";
import { parseFinalAnswer, toolUseLoop, type ToolLoopProvider } from "./tool-use-loop.js";
import { appendSchemaInstruction } from "./schema-instruction.js";
import { omitOptionalNulls, openaiStrictSchema } from "./openai-strict-schema.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import type {
  ResponsesOutputItem,
  ConversationItem,
  ResponsesApiResponse,
  ResponsesBody,
  ResponsesBodyError,
} from "./openai-types.js";
import {
  parseResponsesBody,
  parseToolCalls,
  buildToolResultItems,
  extractFinalText,
  extractReasoning,
} from "./openai-types.js";

const buildJsonSchema = (schema: z.ZodType): Record<string, unknown> =>
  withAdditionalPropertiesFalse(zodToWrittenSchema(schema));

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

const toolToOpenAiSpec = (tool: AnyToolDef): Record<string, unknown> => ({
  type: "function",
  name: tool.name,
  description: tool.description,
  parameters: buildJsonSchema(tool.inputSchema),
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

/** The strict structured-output format body field. */
const textFormatField = (schema: Record<string, unknown>): Record<string, unknown> => ({
  text: { format: { type: "json_schema", name: "structured_output", strict: true, schema } },
});

const reasoningFields = (thinking: LlmRequest<unknown>["thinking"]): Record<string, unknown> =>
  thinking?.type === "enabled" ? { reasoning: { effort: "high", summary: "auto" } } : {};

/**
 * What the API said when it refused the strict schema format: an unsupported
 * keyword or model, which only the API can judge. `undefined` for every other
 * error.
 */
const openAiFormatRefusalOf = (error: FrameworkError): string | undefined =>
  error.kind === "node-crash" &&
  error.httpStatus === 400 &&
  /schema|json_schema|strict|text\.format|structured output|output format|response_format/i.test(error.message)
    ? error.message
    : undefined;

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

/**
 * Why a single-shot request may not be sent, if so. Reasoning models reject
 * `temperature` alongside `reasoning` with an opaque HTTP 400; the caller's
 * temperature is never silently dropped.
 */
const temperatureRefusal = (req: LlmRequest<unknown>): Result<never, FrameworkError> | null =>
  validateTemperature(req.temperature, req.nodeId) ??
  (req.thinking?.type === "enabled" && req.temperature !== undefined
    ? err({
        kind: "validation",
        nodeId: req.nodeId,
        message:
          "temperature cannot be combined with thinking (OpenAI reasoning models reject the pair) — unset one of them",
      })
    : null);

/**
 * Read a single-shot answer. An `incomplete` response whose text still fits the
 * schema is an answer; any failure of one is non-retriable, for the reasons on
 * {@link toTurnOutcome}, and names why the response stopped.
 */
const structuredAnswer = <O>(
  body: ResponsesBody,
  req: LlmRequest<O>,
  normalizeParsed: (value: unknown) => unknown,
): Result<LlmResponse<O>, FrameworkError> => {
  const response = body.document;
  if (response.status === "failed") return responseFailedError(body, req.nodeId);
  const output = outputItemsOf(response);
  const text = extractFinalText(output);
  const truncated = response.status === "incomplete";
  if (!text) {
    return err({
      kind: "node-crash",
      retriability: truncated ? "non-retriable" : "retriable",
      nodeId: req.nodeId,
      message: `Responses API returned no text output (${truncated ? incompleteDetail(response) : `response.status: ${response.status ?? "unknown"}`}): ${truncateErrorBody(JSON.stringify(body.json))}`,
      ...reportedUsageField(response),
    });
  }
  const answer = parseFinalAnswer(
    text,
    req,
    reportedUsageField(response).usage,
    extractReasoning(output),
    normalizeParsed,
  );
  if (answer.ok || !truncated) return answer;
  if (answer.error.kind === "llm-output-invalid") {
    return err({
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: req.nodeId,
      message: `${answer.error.message} (${incompleteDetail(response)})`,
      ...(answer.error.usage === undefined ? {} : { usage: answer.error.usage }),
    });
  }
  return err({
    ...answer.error,
    retriability: "non-retriable",
    message: `${answer.error.message} (${incompleteDetail(response)})`,
  });
};

interface CallContext {
  readonly nodeId: NodeId;
  readonly tracer: Tracer | null;
  readonly signal: AbortSignal | undefined;
  /** Per-request timeout override, used to keep a tool-loop turn inside its total deadline. */
  readonly requestTimeoutMs?: number | undefined;
}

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
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Result<ResponsesBody, ResponsesFailure>> {
    const { url, headers } = this.buildRequestConfig();
    const t = createTimeoutSignal(timeoutMs, signal);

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
        throw new Error(`request timed out after ${timeoutMs}ms`, { cause: "timeout" });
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

  /**
   * One request and its span. A POST that yields no Responses document is a
   * typed error; the caller still reads the document's `status`.
   */
  private async request(
    model: string,
    fields: Record<string, unknown>,
    call: CallContext,
  ): Promise<Result<ResponsesBody, FrameworkError>> {
    try {
      const posted = await withLlmSpan(
        call.tracer,
        { provider: this.provider, model, operation: "chat" },
        async () => {
          const r = await this.postResponses({ model, ...fields }, call.signal, call.requestTimeoutMs);
          if (r.ok) recordResponseAttributes(r.value.document);
          return r;
        },
      );
      return posted.ok ? posted : responsesFailureToError(posted.error, call.nodeId);
    } catch (error) {
      return classifyLlmError(error, call.nodeId, {
        timeoutMs: call.requestTimeoutMs ?? this.requestTimeoutMs,
        callerAborted: call.signal?.aborted,
      });
    }
  }

  async sendStructured<O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> {
    let writtenSchema: Record<string, unknown>;
    let strictSchema: Record<string, unknown> | undefined;
    try {
      writtenSchema = buildJsonSchema(req.schema);
      strictSchema = openaiStrictSchema(writtenSchema);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }
    const thinkingError = validateThinking(req.thinking, req.nodeId);
    if (thinkingError !== null) return thinkingError;
    const refusal = temperatureRefusal(req);
    if (refusal !== null) return refusal;
    const model = this.modelOverride ?? req.model;
    const call = { nodeId: req.nodeId, tracer: req.tracer ?? null, signal: req.signal };
    const send = (strict: Record<string, unknown> | undefined) =>
      this.request(
        model,
        {
          input: [
            { role: "developer", content: strict === undefined ? appendSchemaInstruction(req.system, writtenSchema) : req.system },
            { role: "user", content: req.user },
          ],
          ...(strict === undefined ? {} : textFormatField(strict)),
          ...reasoningFields(req.thinking),
          ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
        },
        call,
      );
    let body = await send(strictSchema);
    if (!body.ok && strictSchema !== undefined) {
      const formatRefusal = openAiFormatRefusalOf(body.error);
      if (formatRefusal !== undefined) {
        logFrameworkWithoutThrowing("warn", "llm.output-format-refused", {
          nodeId: req.nodeId,
          model,
          message: formatRefusal,
        });
        body = await send(undefined);
      }
    }
    const normalizeParsed = (value: unknown): unknown => omitOptionalNulls(writtenSchema, value);
    return body.ok ? structuredAnswer(body.value, req, normalizeParsed) : body;
  }

  /** The wire side of one tool loop: it owns the conversation. */
  private toolLoopProvider<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
    model: string,
    plan: {
      readonly writtenSchema: Record<string, unknown>;
      readonly strictSchema: Record<string, unknown> | undefined;
      readonly tools: readonly Record<string, unknown>[];
      readonly toolChoice: string;
    },
  ): ToolLoopProvider {
    let offerFormat = plan.strictSchema !== undefined;
    const fieldsFor = (): Record<string, unknown> => ({
      tools: plan.tools,
      tool_choice: plan.toolChoice,
      ...(offerFormat && plan.strictSchema !== undefined ? textFormatField(plan.strictSchema) : {}),
      ...reasoningFields(req.thinking),
    });
    const systemFor = (): string =>
      offerFormat ? req.system : appendSchemaInstruction(req.system, plan.writtenSchema);
    const conversation: ConversationItem[] = [
      { role: "developer", content: systemFor() },
      { role: "user", content: req.user },
    ];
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
        let body = await this.request(model, { input: conversation, ...fieldsFor() }, callCtx);
        if (!body.ok && offerFormat) {
          const formatRefusal = openAiFormatRefusalOf(body.error);
          if (formatRefusal !== undefined) {
            logFrameworkWithoutThrowing("warn", "llm.output-format-refused", {
              nodeId: req.nodeId,
              model,
              message: formatRefusal,
            });
            offerFormat = false;
            conversation[0] = { role: "developer", content: systemFor() };
            body = await this.request(model, { input: conversation, ...fieldsFor() }, callCtx);
          }
        }
        if (!body.ok) return body;
        // Classify first: only a successful turn's output enters the transcript.
        const outcome = toTurnOutcome(body.value, req.nodeId);
        if (outcome.ok) conversation.push(...outputItemsOf(body.value.document));
        return outcome;
      },
      appendToolResults: (results) => {
        conversation.push(...buildToolResultItems(results));
      },
    };
  }

  async sendWithTools<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> {
    const thinkingError = validateThinking(req.thinking, req.nodeId);
    if (thinkingError !== null) return thinkingError;
    const model = this.modelOverride ?? req.model;
    let writtenSchema: Record<string, unknown>;
    let strictSchema: Record<string, unknown> | undefined;
    let tools: readonly Record<string, unknown>[];
    let toolChoice: string;
    try {
      writtenSchema = buildJsonSchema(req.schema);
      strictSchema = openaiStrictSchema(writtenSchema);
      tools = req.tools.map(toolToOpenAiSpec);
      toolChoice = toolChoiceToOpenAi(req.toolChoice);
    } catch (e) {
      return schemaConstructionError(e, req.nodeId);
    }

    return toolUseLoop(
      this.toolLoopProvider(req, ctx, model, { writtenSchema, strictSchema, tools, toolChoice }),
      {
        nodeId: req.nodeId,
        model,
        schema: req.schema,
        tools: req.tools,
        maxIterations: req.maxIterations ?? 10,
        deadlineMs: req.deadlineMs,
        signal: req.signal,
        normalizeParsed: (value) => omitOptionalNulls(writtenSchema, value),
      },
      ctx,
    );
  }
}
