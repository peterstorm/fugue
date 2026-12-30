// Provider-agnostic tool-use loop. Providers implement ToolLoopProvider (the
// wire format); the loop owns iteration limit, deadline, abort, token
// accumulation, tool dispatch and final-answer parsing.

import type { z } from "zod";
import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";
import type { FrameworkError, PartialTokenUsage } from "../types/errors.js";
import { usageOfError } from "../types/errors.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import type { NodeId, RunId, DagId } from "../types/ids.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";
import type { LlmResponse, AnyToolDef } from "../types/llm.js";
import type { TokenUsage } from "../types/token-usage.js";
import { NO_TOKENS, addUsage, totalTokens } from "../types/token-usage.js";
import type { NodeContext } from "../types/node.js";
import { ensureToolEffects, ensureToolNames } from "./tools.js";
import {
  dispatchToolCallsWithSpans,
  type ToolCall,
  type ToolDispatchResult,
} from "./tool-dispatch.js";

/**
 * Result of one LLM turn, normalized across providers. Extends `TokenUsage`
 * so turns fold with `addUsage`, cache split included (FR-PC-007).
 */
interface TurnResult extends TokenUsage {
  /** Tool calls requested by the model. Empty array = final answer turn. */
  readonly toolCalls: readonly ToolCall[];
  /** Text content from the model (present on final-answer turns). */
  readonly textContent: string | undefined;
  readonly thinking?: string | undefined;
}

/** Provider-specific adapter between its SDK wire format and the loop types. */
export interface ToolLoopProvider {
  /** Execute one LLM turn: SDK call, timeout, abort detection and span. */
  call(turn: number): Promise<Result<TurnResult, FrameworkError>>;
  /** Append tool dispatch results to the conversation before the next `call()`. */
  appendToolResults(results: readonly ToolDispatchResult[]): void;
}

interface ToolUseLoopConfig<O> {
  readonly nodeId: NodeId;
  readonly model: string;
  readonly schema: z.ZodType<O>;
  readonly tools: readonly AnyToolDef[];
  readonly maxIterations: number;
  readonly deadlineMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Injectable clock for deadline enforcement. Defaults to `Date.now`. */
  readonly now?: () => number;
}

const stripCodeFences = (text: string): string =>
  text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();

/**
 * Attach the loop's accumulated cross-turn usage to a terminal error, so a
 * mid-loop failure still attributes tokens burned by completed turns (FR-001).
 * The error's own `usage` (the in-flight turn, not yet in `prior`) is added.
 * A kind with no `usage` field cannot carry the totals, so they are emitted as
 * an `llm.usage-unattributed` warning with the nodeId/runId/dagId triple that
 * keeps them joinable to the run.
 */
const withAccumulatedUsage = (
  e: FrameworkError,
  prior: TokenUsage,
  corr: { readonly nodeId: NodeId; readonly runId: RunId; readonly dagId: DagId },
): FrameworkError => {
  const own = usageOfError(e);
  if (e.kind !== "node-crash" && e.kind !== "transient" && e.kind !== "aborted") {
    if (totalTokens(prior) > 0) {
      logFrameworkWithoutThrowing("warn", "llm.usage-unattributed", {
        errorKind: e.kind,
        tokensIn: prior.tokensIn,
        tokensOut: prior.tokensOut,
        cacheWriteTokens: prior.cacheWriteTokens,
        cacheReadTokens: prior.cacheReadTokens,
        nodeId: corr.nodeId,
        runId: corr.runId,
        dagId: corr.dagId,
      });
    }
    return e;
  }
  // Absent means no attributable tokens (errors.ts); never stamp `{0, 0}`.
  if (own === undefined && totalTokens(prior) === 0) return e;
  const usage: PartialTokenUsage = addUsage(prior, own ?? NO_TOKENS);
  return { ...e, usage };
};

/** Why the next turn may not start, if so. */
const turnRefusal = (
  turn: number,
  deadlinePassed: boolean,
  config: Pick<ToolUseLoopConfig<unknown>, "nodeId" | "deadlineMs" | "signal">,
  ctx: NodeContext,
): FrameworkError | undefined => {
  if (deadlinePassed) {
    return {
      kind: "transient",
      nodeId: config.nodeId,
      message: `Total deadline of ${config.deadlineMs}ms exceeded after ${turn} turns`,
    };
  }
  return config.signal?.aborted || ctx.signal?.aborted ? { kind: "aborted", reason: "signal" } : undefined;
};

/**
 * Run one turn's tool calls and hand the results to the provider. A throw here
 * (e.g. `asToolContext` rejecting a node without `requires: ["llm"]`) is an
 * authoring error: non-retriable, and the tokens burned so far must still ride
 * the typed error (FR-001).
 */
const runToolCalls = async (
  provider: ToolLoopProvider,
  toolCalls: readonly ToolCall[],
  { nodeId, model, tools }: Pick<ToolUseLoopConfig<unknown>, "nodeId" | "model" | "tools">,
  ctx: NodeContext,
): Promise<FrameworkError | undefined> => {
  const crash = (what: string, e: unknown): FrameworkError => ({
    kind: "node-crash",
    retriability: "non-retriable",
    nodeId,
    message: `${what} threw: ${safeErrorMessage(e)}`,
  });
  let results: Awaited<ReturnType<typeof dispatchToolCallsWithSpans>>;
  try {
    results = await dispatchToolCallsWithSpans(toolCalls, tools, ctx, { nodeId, model });
  } catch (e) {
    return crash("tool dispatch", e);
  }
  try {
    provider.appendToolResults(results);
    return undefined;
  } catch (e) {
    return crash("provider.appendToolResults", e);
  }
};

const toolListError = (tools: readonly AnyToolDef[], nodeId: NodeId): FrameworkError | undefined => {
  try {
    ensureToolNames(tools);
    ensureToolEffects(tools);
    return undefined;
  } catch (e) {
    return { kind: "validation", nodeId, message: safeErrorMessage(e) };
  }
};

/**
 * Run the tool-use loop until the model emits a final answer matching
 * `schema`, or the iteration limit, deadline or abort ends it.
 */
export const toolUseLoop = async <O>(
  provider: ToolLoopProvider,
  config: ToolUseLoopConfig<O>,
  ctx: NodeContext,
): Promise<Result<LlmResponse<O>, FrameworkError>> => {
  const { nodeId } = config;
  const invalidTools = toolListError(config.tools, nodeId);
  if (invalidTools !== undefined) return err(invalidTools);

  let accumulated: TokenUsage = NO_TOKENS;
  let lastThinking: string | undefined;
  const nowFn = config.now ?? Date.now;
  const deadline = config.deadlineMs ? nowFn() + config.deadlineMs : Infinity;
  const corr = { nodeId, runId: ctx.runId, dagId: ctx.dagId } as const;
  // Every terminal error carries the usage accumulated when it fires.
  const fail = (error: FrameworkError): Result<never, FrameworkError> =>
    err(withAccumulatedUsage(error, accumulated, corr));

  for (let turn = 0; turn < config.maxIterations; turn++) {
    const refusal = turnRefusal(turn, nowFn() >= deadline, config, ctx);
    if (refusal !== undefined) return fail(refusal);

    const turnResult = await provider.call(turn);
    if (!turnResult.ok) return fail(turnResult.error);
    const { toolCalls, textContent, thinking } = turnResult.value;
    accumulated = addUsage(accumulated, turnResult.value);
    if (thinking) lastThinking = thinking;

    if (toolCalls.length === 0) {
      return textContent === undefined
        ? fail({ kind: "node-crash", retriability: "retriable", nodeId, message: "Final turn had no text content to parse" })
        : parseFinalAnswer(textContent, config, totalTokens(accumulated) === 0 ? undefined : accumulated, lastThinking);
    }
    const toolFailure = await runToolCalls(provider, toolCalls, config, ctx);
    if (toolFailure !== undefined) return fail(toolFailure);
  }

  return fail({
    kind: "node-crash",
    nodeId,
    message: `Tool-call iteration limit (${config.maxIterations}) reached`,
    retriability: "non-retriable",
  });
};

type NodeCrash = Extract<FrameworkError, { kind: "node-crash" }>;

/**
 * Read a model's written answer: JSON, with or without a code fence, that fits
 * the schema. A failure carries the `usage` it is given: the tokens were spent.
 * `undefined` means that none was reported; a failure then has no `usage` field,
 * and an answer counts zero.
 */
export const parseFinalAnswer = <O>(
  text: string,
  { nodeId, schema }: Pick<ToolUseLoopConfig<O>, "nodeId" | "schema">,
  usage: TokenUsage | undefined,
  thinking: string | undefined,
): Result<LlmResponse<O>, NodeCrash> => {
  const fail = (message: string, stack?: string): Result<never, NodeCrash> =>
    err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId,
      message,
      ...(usage === undefined ? {} : { usage }),
      ...(stack === undefined ? {} : { stack }),
    });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFences(text));
  } catch (e) {
    return fail(`Not valid JSON (${safeErrorMessage(e)}): ${text.slice(0, 200)}`);
  }
  let validated: z.ZodSafeParseResult<O>;
  try {
    validated = schema.safeParse(parsed);
  } catch (e) {
    // The author's own code, such as a transform, can throw.
    return fail(`Schema validation threw: ${safeErrorMessage(e)}`, safeErrorStack(e));
  }
  if (!validated.success) return fail(`Schema validation failed: ${validated.error.message}`);
  return ok({ output: validated.data, ...(usage ?? NO_TOKENS), thinking, rawText: text });
};
