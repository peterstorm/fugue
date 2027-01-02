// LLM-facing public types. They live beside `NodeContext` so the only cycle
// is the type-only `node.ts ↔ llm.ts` edge; runtime helpers (`tool`,
// `toolName`) are in `llm/tools.ts`.

import type { z } from "zod";
import { err, ok, type Result } from "./result.js";
import type { FrameworkError } from "./errors.js";
import type { EffectNodeContext, NodeContext } from "./node.js";
import type { ToolSideEffects, UnkeyedToolSideEffects } from "./side-effects.js";
import type { NodeId } from "./ids.js";
import type { TokenUsage } from "./token-usage.js";
import type { Tracer } from "./tracer.js";

// Minted only by `toolName()` / `assertValidToolName()` in `llm/tools.ts`.
declare const __toolNameBrand: unique symbol;
export type ToolName = string & { readonly [__toolNameBrand]: void };

// Prompt caching: the caller declares what is stable; the framework derives
// where the breakpoints go (`llm/prompt-cache.ts`).

/**
 * Provider-side prompt-cache lifetime. Not a raw string: the provider accepts
 * exactly two values, priced differently — a 5-minute entry costs 1.25x the
 * base input rate to write, a 1-hour entry 2x. With Claude, reads are 0.1x or less either way, so
 * `5m` breaks even at two requests and `1h` at three.
 */
export type CacheTtl = "5m" | "1h";

/**
 * Cache policy for a single-shot call. `static-prefix` asserts the system
 * prompt, and a tool loop's tools, are stable across calls (caching is a prefix
 * match over `tools → system → messages`). Omitted or `none` emits no `cache_control`
 * (FR-PC-004); opt-in because a unique prefix pays the write premium for nothing.
 */
export type SingleShotCachePolicy =
  | { readonly kind: "none" }
  | { readonly kind: "static-prefix"; readonly ttl: CacheTtl };

/**
 * Cache policy for a tool-use loop, which adds `conversation`: a rolling
 * breakpoint on each completed turn so turn N reads the prefix turn N-1 wrote.
 */
export type ConversationCachePolicy =
  | SingleShotCachePolicy
  | { readonly kind: "conversation"; readonly ttl: CacheTtl };

declare const __llmModelIdBrand: unique symbol;

/** Non-empty provider model identity used by fixed pricing policies. */
export type LlmModelId = string & { readonly [__llmModelIdBrand]: void };

/** Total parser for model identities crossing an untrusted boundary. */
export const tryLlmModelId = (value: unknown): Result<LlmModelId, string> =>
  typeof value === "string" && value.length > 0
    ? ok(value as LlmModelId)
    : err("LLM model identity must be a non-empty string");

/** Smart constructor for trusted authoring/composition sites. */
export const llmModelId = (value: string): LlmModelId => {
  const parsed = tryLlmModelId(value);
  if (!parsed.ok) throw new TypeError(parsed.error);
  return parsed.value;
};

/**
 * Which model identity an LLM binding authorizes for pricing and egress.
 * Dynamic providers use the request model; fixed deployments bind one model
 * during composition and reject conflicting requests before provider egress;
 * `unpriced` marks providers (such as local CLI subprocesses) whose calls
 * cannot be priced against `PRICE_TABLE`, so USD-budgeted runs fail closed.
 */
export type LlmPricingModel =
  | { readonly kind: "request" }
  | { readonly kind: "fixed"; readonly model: LlmModelId }
  | { readonly kind: "unpriced" };


export interface LlmRequest<O> {
  readonly system: string;
  readonly user: string;
  readonly model: string;
  readonly schema: z.ZodType<O>;
  /**
   * Extended thinking on providers that support it: Anthropic sends an enabled
   * thinking budget with a larger max_tokens; OpenAI maps it to
   * `reasoning.effort: "high"`. On Anthropic, temperature cannot be combined
   * with thinking.
   */
  readonly thinking?: { type: "enabled"; budgetTokens: number };
  /**
   * Sampling temperature in [0, 1], the providers' portable range; anything
   * else is a pre-flight `validation` error. Omitted means the provider's
   * default. Cannot be combined with `thinking` on OpenAI. Claude models from
   * Opus 4.7 and Sonnet 5 on refuse it with a 400.
   */
  readonly temperature?: number;
  readonly signal?: AbortSignal | undefined;
  /**
   * Provider-side prompt caching; omitted means `{ kind: "none" }`. Anthropic
   * honours it; OpenAI caches automatically and ignores it. The pipeline still
   * compares the declared policy with the returned usage to detect an inert
   * policy (FR-PC-009).
   */
  readonly cache?: SingleShotCachePolicy;
  /** DAG node identifier for error attribution. */
  readonly nodeId: NodeId;
  /** Tracer for the call's span; omitted or `null` creates none. Prefer `ctx.tracer`. */
  readonly tracer?: Tracer | null;
}

/** A completed LLM call: the parsed output plus the call's `TokenUsage`. */
export interface LlmResponse<O> extends TokenUsage {
  readonly output: O;
  readonly thinking?: string | undefined;
  readonly rawText: string;
  /** Per-turn usage of a tool loop, when the client reports it; each turn is billed at its own prompt size. */
  readonly turns?: readonly TokenUsage[] | undefined;
}

/**
 * The context passed to a tool body. Tools run inside an LLM node, so `ctx.llm`
 * is non-null. `ctx.idempotencyKey` is there when the tool declares a key; it is
 * scoped like a node's and also to the tool, and is the same on a retry when
 * the key function returns the same string for what the model asked then.
 */
export type ToolContext<S extends ToolSideEffects<never> = UnkeyedToolSideEffects> =
  EffectNodeContext<readonly ["llm"], S>;

/**
 * Provider-agnostic tool definition for `LlmClient.sendWithTools`. Input is
 * validated before the body runs and output before it returns to the model.
 */
export interface ToolDef<I, O, S extends ToolSideEffects<I> = ToolSideEffects<I>> {
  /** Identifier sent to the model; construct via `tool({ name })` or `toolName(...)`. */
  readonly name: ToolName;
  /** Natural-language description shown to the model — drives selection. */
  readonly description: string;
  /** Zod schema for the input. Translated to JSON Schema for the provider. */
  readonly inputSchema: z.ZodType<I>;
  /** Zod schema for the output. Validated post-dispatch. */
  readonly outputSchema: z.ZodType<O>;
  /**
   * What a call does outside. The model can call a tool again, and a retry or a
   * resume runs the whole loop again, so an effect says what a repeat does (ADR-0140).
   */
  readonly sideEffects: S;
  /** Thrown errors and invalid outputs go back to the model as `is_error: true` results. */
  readonly run: (input: I, ctx: ToolContext<S>) => Promise<O>;
}

/**
 * Any tool in a list of different ones. `run` takes `never`, so every tool fits
 * and none can be called without the cast that `dispatchToolCall` makes, after
 * it parsed the input with the tool's own schema.
 */
export interface AnyToolDef extends Omit<ToolDef<never, unknown>, "inputSchema" | "run"> {
  readonly inputSchema: z.ZodType;
  readonly run: (input: never, ctx: never) => Promise<unknown>;
}

/** Request for `LlmClient.sendWithTools`; the loop ends when the model emits an answer matching `schema`. */
export interface SendWithToolsRequest<O> {
  readonly system: string;
  readonly user: string;
  readonly model: string;
  readonly tools: readonly AnyToolDef[];
  /** Final structured-output schema. */
  readonly schema: z.ZodType<O>;
  /** Cap on tool-use turns. Default 10. Exceed → Err({ kind: "node-crash", retriability: "non-retriable" }). */
  readonly maxIterations?: number | undefined;
  /** Total wall-clock deadline across all turns (ms). Default: unlimited. Exceed → Err({ kind: "transient" }). */
  readonly deadlineMs?: number;
  /**
   * Extended thinking on providers that support it: Anthropic keeps the budget
   * enabled across turns and preserves thinking blocks in the transcript;
   * OpenAI maps it to `reasoning.effort: "high"`.
   */
  readonly thinking?: { type: "enabled"; budgetTokens: number } | undefined;
  /** Cancellation. Aborted mid-loop returns Err({ kind: "aborted" }). */
  readonly signal?: AbortSignal | undefined;
  /** Provider-side prompt caching; omitted means `{ kind: "none" }`. */
  readonly cache?: ConversationCachePolicy | undefined;
  /**
   * Tool-choice hint. Default `auto` (model decides).
   * `any` forces a tool call on every turn, so the loop cannot end with an
   * answer; `none` disables tools. Claude
   * models from Opus 5.5, Sonnet 5.5 and Fable 5.1 on refuse `any` with a 400:
   * ask for the tool in the prompt.
   */
  readonly toolChoice?: "auto" | "any" | "none" | undefined;
  /**
   * The DAG node that runs the loop, for error attribution. Tool keys use the
   * context's `nodeId`, and this one only outside a DAG.
   */
  readonly nodeId: NodeId;
}

/**
 * Who serves an LLM call, as the OpenTelemetry GenAI conventions name it
 * (`gen_ai.provider.name`). Azure OpenAI is its own provider, not `openai`:
 * a trace must say which endpoint was billed.
 */
export type GenAiProvider = "anthropic" | "openai" | "azure.ai.openai" | "cli";

export interface LlmClient {
  /**
   * Who serves this client's calls, stamped on its LLM spans. The framework's
   * clients always declare it; a client that does not is traced as `unknown`.
   */
  readonly provider?: GenAiProvider;
  /** Single-shot structured output; retries happen at the node level, not in this call. */
  readonly sendStructured: <O>(
    req: LlmRequest<O>,
  ) => Promise<Result<LlmResponse<O>, FrameworkError>>;
  /** Run a tool-using loop until the model's answer parses against `req.schema`; tools receive `ctx`. */
  readonly sendWithTools: <O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
  ) => Promise<Result<LlmResponse<O>, FrameworkError>>;
}
