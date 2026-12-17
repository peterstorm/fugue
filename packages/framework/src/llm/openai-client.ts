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

// ---------------------------------------------------------------------------
// HTTP outcome of one POST /responses
// ---------------------------------------------------------------------------

/**
 * Why a POST did not yield a Responses document. Every arm keeps the HTTP
 * status and the raw body text, so each failure is debuggable from the error
 * alone; a 200 whose body did not parse says why (`ResponsesBodyError`).
 */
type ResponsesFailure = (
  | { readonly kind: "http-status" }
  | ResponsesBodyError
) & { readonly status: number; readonly bodyText: string };

/**
 * The typed error for a failed POST — pure. A non-OK status and a non-JSON
 * 200 both take the shared HTTP policy (`httpFailureToError`) unchanged. JSON
 * of the wrong shape takes the same classification but NAMES the mismatch, so
 * it is never mistaken for a proxy interstitial.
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
 * Normalise a Responses `usage` block into the framework's `TokenUsage`.
 *
 * The mirror image of `anthropicUsage`, and the asymmetry is the point:
 * OpenAI's `input_tokens` ALREADY INCLUDES cached tokens, so this passes the
 * total through unchanged where the Anthropic client sums. Getting this
 * backwards would double-count every cached prompt token and inflate every
 * budget — hence a dedicated regression test per client.
 *
 * OpenAI caches automatically and exposes no write/read distinction, so
 * `cacheWriteTokens` is always 0: reporting a write we cannot observe would be
 * a fabricated figure, and cost weights writes differently from reads.
 *
 * `cached_tokens` is untrusted JSON — clamped into `[0, tokensIn]` so a
 * malformed report cannot break the `TokenUsage` invariant downstream.
 *
 * @satisfies FR-PC-010 — OpenAI reports `cached_tokens` as `cacheReadTokens`
 */
const openAiUsage = (usage: ResponsesApiResponse["usage"]): TokenUsage => {
  // Same sanitization as the Anthropic client — every producer of a
  // `TokenUsage` clamps every field, so the invariant holds at construction
  // rather than being re-defended inconsistently downstream.
  const tokensIn = sanitizeCount(usage?.input_tokens ?? 0);
  // Additionally capped at the prompt total: unlike a write, a read is a SHARE
  // of `tokensIn`, so a report claiming more cached tokens than the prompt held
  // would make the derived uncached remainder negative.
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

/** Stamp a parsed document's usage and identity on the active LLM span — one encoding for both send paths. */
const recordResponseAttributes = (response: ResponsesApiResponse): void => {
  setLlmUsageAttributes(openAiUsage(response.usage));
  setLlmResponseAttributes({
    model: response.model,
    id: response.id,
    finishReasons: response.status ? [response.status] : undefined,
  });
};

/**
 * Classify a `response.status === "failed"` Responses body. The API populates
 * `error.code` / `error.message` on this arm; without an explicit check it
 * would sail past the `incomplete` short-circuit into the generic no-text /
 * malformed-success arm as a retriable node-crash, losing the provider's
 * stated reason and retrying a deterministic failure. Retriability is derived
 * from the code: `rate_limit_exceeded` → transient, `server_error` → retriable
 * node-crash, any other code (invalid_prompt, content policy, …) →
 * non-retriable. The turn's usage — threaded by callers only when the failed
 * body actually reports one ("absent means no attributable tokens", see
 * types/errors.ts) — rides along on EVERY arm so a failed turn's burned
 * tokens never escape budget accounting (FR-001).
 */
function responseFailedError(
  body: ResponsesBody,
  nodeId: NodeId,
  usage?: TokenUsage,
): Result<never, FrameworkError> {
  const response = body.document;
  const code = response.error?.code;
  const detail = truncateErrorBody(response.error?.message ?? JSON.stringify(body.json));
  const message = `Responses API failed (response.status: failed${code ? `, error.code: ${code}` : ""}): ${detail}`;
  if (code === "rate_limit_exceeded") {
    return err({ kind: "transient", nodeId, message, ...(usage ? { usage } : {}) });
  }
  const retriability = code === "server_error" ? ("retriable" as const) : ("non-retriable" as const);
  return err({ kind: "node-crash", retriability, nodeId, message, ...(usage ? { usage } : {}) });
}

/**
 * Annotation for `response.status === "incomplete"` messages. Names the API's
 * stated reason (`incomplete_details.reason`) when present, so the two
 * truncation causes (`max_output_tokens` vs `content_filter`) are
 * distinguishable from the error message alone — mirrors how `error.code`
 * is surfaced on the failed arm.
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
    .with("auto", () => "auto")
    .with(undefined, () => "auto")
    .exhaustive();


/** Constructor options for {@link OpenAILlmClient}. */
export interface OpenAILlmClientOpts {
  /** API key sent on every request (Authorization header for OpenAI, `api-key` header for Azure). */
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
  /** Per-request timeout in ms. Default 120s. */
  readonly requestTimeoutMs?: number;
  /**
   * When set, overrides the model field in every request body.
   * Used for Azure deployments where all requests route to a single model.
   */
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
  /** `azure.ai.openai` for an Azure deployment, else `openai` — read from {@link deployment}, as the request is. */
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
    try {
      httpRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: t.signal,
      });
    } catch (e) {
      // Distinguish caller-cancellation from timeout. Both surface as
      // AbortError at the fetch boundary; tag the timeout so the outer
      // handler can classify it as transient.
      //
      // Priority when both timeout and caller-signal fire simultaneously:
      // - t.timedOut() && !signal?.aborted → transient (retriable)
      // - signal?.aborted → aborted (caller cancelled)
      // Whichever AbortSignal fires first wins at fetch level; our
      // timedOut() flag disambiguates after the fact.
      if (e instanceof Error && e.name === "AbortError" && t.timedOut() && !signal?.aborted) {
        throw new Error(`request timed out after ${this.requestTimeoutMs}ms`, { cause: "timeout" });
      }
      throw e;
    } finally {
      t.cleanup();
    }

    const text = await httpRes.text();
    if (!httpRes.ok) {
      return err({ kind: "http-status", status: httpRes.status, bodyText: text });
    }
    // A 200 body is untrusted until parsed. Neither failure may escape as a
    // raw SyntaxError or a property read on the wrong shape: both carry the
    // status and the body text, and the kind keeps "not JSON" (a proxy
    // interstitial, an HTML error page) apart from "JSON of the wrong shape".
    const parsed = parseResponsesBody(text);
    return parsed.ok
      ? parsed
      : err({ ...parsed.error, status: httpRes.status, bodyText: text });
  }

  async sendStructured<O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> {
    // Pre-flight: schema construction is deterministic — non-retriable on failure
    let schema: Record<string, unknown>;
    try {
      schema = buildJsonSchema(req.schema as z.ZodType<any>);
    } catch (e) {
      return err({
        kind: "validation",
        nodeId: req.nodeId,
        message: `Schema construction failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }

    // Pre-flight: an out-of-range/non-finite temperature is a deterministic
    // caller error — typed validation failure before anything reaches the wire.
    const temperatureError = validateTemperature(req.temperature, req.nodeId);
    if (temperatureError !== null) return temperatureError;

    // Pre-flight: reasoning models reject `temperature` alongside `reasoning`
    // with an opaque HTTP 400. That combination is a deterministic caller
    // error — surface it as a typed validation failure at the seam rather
    // than letting the wire round-trip crash the node (and never silently
    // drop the caller's temperature).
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
        text: {
          format: {
            type: "json_schema",
            name: "structured_output",
            strict: true,
            schema,
          },
        },
      };

      if (req.thinking?.type === "enabled") {
        body.reasoning = { effort: "high", summary: "auto" };
      }

      if (req.temperature !== undefined) {
        body.temperature = req.temperature;
      }

      const httpResult = await withLlmSpan(
        req.tracer ?? null,
        { provider: this.provider, model: this.modelOverride ?? req.model, operation: "chat" },
        async () => {
          const r = await this.postResponses(body, req.signal);
          if (r.ok) recordResponseAttributes(r.value.document);
          return r;
        },
      );
      if (!httpResult.ok) {
        // The shared 429/4xx/5xx policy — see `responsesFailureToError`.
        return responsesFailureToError(httpResult.error, req.nodeId);
      }
      const responseBody = httpResult.value;
      const response = responseBody.document;
      const output: readonly ResponsesOutputItem[] = response.output ?? [];

      // `response.status === "failed"` carries the API's own error.code /
      // error.message — classify it explicitly (retriability derived from the
      // code) rather than letting it fall through to the generic no-text arm
      // as a blindly-retriable crash that discards the stated reason.
      if (response.status === "failed") {
        // Usage is threaded only when the failed body actually reports it —
        // "absent means no attributable tokens" (types/errors.ts); stamping
        // a fabricated `{0, 0}` would make that state representable two ways.
        return responseFailedError(
          responseBody,
          req.nodeId,
          response.usage ? openAiUsage(response.usage) : undefined,
        );
      }

      // `response.status === "incomplete"` means the output was TRUNCATED or
      // filtered (see `incomplete_details.reason`). `max_output_tokens` is
      // deterministic — the identical request hits the identical cap.
      // `content_filter` is NOT guaranteed to reproduce (filtering depends on
      // the sampled output), but it signals a policy response to this input,
      // so retrying against the budget is not worth it. Hence a non-retriable
      // failure on every arm below (mirrors the Anthropic stop_reason
      // max_tokens treatment).
      const truncated = response.status === "incomplete";
      const retriability = truncated ? ("non-retriable" as const) : ("retriable" as const);

      // The turn's usage rides along on every terminal error arm below so a
      // malformed success / parse failure still attributes the burned tokens
      // (FR-001) — threaded only when the body actually reports one
      // ("absent means no attributable tokens", types/errors.ts).
      const usage = response.usage ? openAiUsage(response.usage) : undefined;

      const messageBlock = output.find(isMessageBlock);
      const textPart = messageBlock?.content.find(isOutputTextPart);
      const rawText = textPart?.text ?? "";

      if (!rawText) {
        // A 200 whose body carries no message/output_text is a malformed
        // success — snapshot what the API actually sent (status + truncated
        // body) so the failure is debuggable from this error alone.
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Responses API returned no text output (response.status: ${response.status ?? "unknown"}): ${truncateErrorBody(JSON.stringify(responseBody.json))}`,
          ...(usage ? { usage } : {}),
        });
      }

      const thinking = extractReasoning(output);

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
          ...(usage ? { usage } : {}),
        });
      }

      const parsed = req.schema.safeParse(raw);
      if (!parsed.success) {
        return err({
          kind: "node-crash",
          retriability,
          nodeId: req.nodeId,
          message: `Schema validation failed${truncated ? ` (${incompleteDetail(response)})` : ""}: ${parsed.error.message}`,
          ...(usage ? { usage } : {}),
        });
      }

      return ok({
        output: parsed.data as O,
        // A body without a `usage` block reported no tokens at all — the same
        // "absent means nothing attributable" contract the error arms use.
        ...(usage ?? NO_TOKENS),
        thinking,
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
    const maxIterations = req.maxIterations ?? 10;
    // Pre-flight: schema/tool-spec construction (zodToJsonSchema) is
    // deterministic — a throw here must stay inside the Result boundary as a
    // typed non-retriable validation error (mirrors sendStructured).
    let finalSchema: Record<string, unknown>;
    let toolSpecs: Record<string, unknown>[];
    try {
      finalSchema = buildJsonSchema(req.schema as z.ZodType<any>);
      toolSpecs = req.tools.map(toolToOpenAiSpec);
    } catch (e) {
      return err({
        kind: "validation",
        nodeId: req.nodeId,
        message: `Schema construction failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    const toolChoice = toolChoiceToOpenAi(req.toolChoice);

    const conversation: ConversationItem[] = [
      { role: "developer", content: req.system },
      { role: "user", content: req.user },
    ];

    const provider: ToolLoopProvider = {
      call: async (_turn: number) => {
        const body: Record<string, unknown> = {
          model: this.modelOverride ?? req.model,
          input: conversation,
          tools: toolSpecs,
          tool_choice: toolChoice,
          text: {
            format: {
              type: "json_schema",
              name: "structured_output",
              strict: true,
              schema: finalSchema,
            },
          },
        };

        if (req.thinking?.type === "enabled") {
          body.reasoning = { effort: "high", summary: "auto" };
        }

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

        if (!httpResult.ok) {
          // The shared 429/4xx/5xx policy — see `responsesFailureToError`.
          return responsesFailureToError(httpResult.error, req.nodeId);
        }

        const responseBody = httpResult.value;
        const response = responseBody.document;
        const output: readonly ResponsesOutputItem[] = response.output ?? [];
        const turnUsage = openAiUsage(response.usage);

        // `response.status === "failed"` carries the API's own error.code /
        // error.message — classify it explicitly (retriability from the code)
        // instead of letting the empty output fall through to the loop's
        // context-free "no text content to parse" retriable arm.
        if (response.status === "failed") {
          // Usage only when the failed body reports it — see the
          // sendStructured arm for the "absent means no attributable
          // tokens" contract.
          return responseFailedError(
            responseBody,
            req.nodeId,
            response.usage ? turnUsage : undefined,
          );
        }

        // `response.status === "incomplete"` means this turn's output was
        // TRUNCATED or filtered (see `incomplete_details.reason`) — the tool
        // calls / final answer are unreliable. `max_output_tokens` is
        // deterministic (the identical request hits the identical cap);
        // `content_filter` is NOT guaranteed to reproduce (filtering depends
        // on the sampled output) but signals a policy response to this input,
        // so retrying against the budget is not worth it. Hence a
        // non-retriable failure (mirrors the Anthropic stop_reason max_tokens
        // treatment). The turn's own usage rides along so the loop still
        // attributes the burned tokens.
        if (response.status === "incomplete") {
          return err({
            kind: "node-crash",
            retriability: "non-retriable",
            nodeId: req.nodeId,
            message: `Responses API returned an incomplete (truncated) response (${incompleteDetail(response)}): ${truncateErrorBody(JSON.stringify(responseBody.json))}`,
            usage: turnUsage,
          });
        }

        const reasoning = extractReasoning(output);

        // Echo all output items into the conversation
        for (const item of output) conversation.push(item);

        const toolCalls = parseToolCalls(output);
        const textContent = toolCalls.length === 0 ? extractFinalText(output) : undefined;

        // A terminal turn with neither tool calls nor text is a malformed
        // success. The failed/incomplete statuses short-circuit above; every
        // RESIDUAL status (cancelled, queued, …) would otherwise hand
        // `textContent: undefined` to the loop's context-free "no text
        // content to parse" arm, losing the status. Mirror sendStructured's
        // no-text arm: name the status and snapshot the (truncated) body so
        // the unknown terminal state is diagnosable from the error alone.
        // Classification is unchanged — retriable, like the arm it replaces.
        if (toolCalls.length === 0 && textContent === undefined) {
          return err({
            kind: "node-crash",
            retriability: "retriable",
            nodeId: req.nodeId,
            message: `Responses API returned no tool calls and no text output (response.status: ${response.status ?? "unknown"}): ${truncateErrorBody(JSON.stringify(responseBody.json))}`,
            ...(response.usage ? { usage: turnUsage } : {}),
          });
        }

        return ok({
          toolCalls,
          textContent,
          ...turnUsage,
          thinking: reasoning,
        });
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
      maxIterations,
      deadlineMs: req.deadlineMs,
      signal: req.signal,
    }, ctx);
  }
}
