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
import { safeErrorMessage } from "../types/safe-error.js";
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

/**
 * Run the tool-use loop until the model emits a final answer matching
 * `schema`, or the iteration limit, deadline or abort ends it.
 */
export const toolUseLoop = async <O>(
  provider: ToolLoopProvider,
  config: ToolUseLoopConfig<O>,
  ctx: NodeContext,
): Promise<Result<LlmResponse<O>, FrameworkError>> => {
  try {
    ensureToolNames(config.tools);
    ensureToolEffects(config.tools);
  } catch (e) {
    return err({
      kind: "validation",
      nodeId: config.nodeId,
      message: safeErrorMessage(e),
    });
  }

  let accumulated: TokenUsage = NO_TOKENS;
  let lastThinking: string | undefined;
  const nowFn = config.now ?? Date.now;
  const deadline = config.deadlineMs ? nowFn() + config.deadlineMs : Infinity;
  const corr = { nodeId: config.nodeId, runId: ctx.runId, dagId: ctx.dagId } as const;
  // Every terminal error carries the usage accumulated when it fires.
  const fail = (error: FrameworkError): Result<never, FrameworkError> =>
    err(withAccumulatedUsage(error, accumulated, corr));

  for (let turn = 0; turn < config.maxIterations; turn++) {
    if (nowFn() >= deadline) {
      return fail({
        kind: "transient",
        nodeId: config.nodeId,
        message: `Total deadline of ${config.deadlineMs}ms exceeded after ${turn} turns`,
      });
    }
    if (config.signal?.aborted || ctx.signal?.aborted) {
      return fail({ kind: "aborted", reason: "signal" });
    }

    const turnResult = await provider.call(turn);
    if (!turnResult.ok) {
      return fail(turnResult.error);
    }

    const t = turnResult.value;
    accumulated = addUsage(accumulated, t);
    if (t.thinking) lastThinking = t.thinking;

    if (t.toolCalls.length === 0) {
      if (t.textContent === undefined) {
        return fail({
          kind: "node-crash",
          retriability: "retriable",
          nodeId: config.nodeId,
          message: "Final turn had no text content to parse",
        });
      }
      return parseFinalAnswer(t.textContent, config, accumulated, lastThinking);
    }

    // A throw here (e.g. `asToolContext` rejecting a node without
    // `requires: ["llm"]`) is an authoring error: non-retriable, and the tokens
    // burned so far must still ride the typed error (FR-001).
    let results: Awaited<ReturnType<typeof dispatchToolCallsWithSpans>>;
    try {
      results = await dispatchToolCallsWithSpans(t.toolCalls, config.tools, ctx, { nodeId: config.nodeId, model: config.model });
    } catch (e) {
      return fail({
        kind: "node-crash",
        retriability: "non-retriable",
        nodeId: config.nodeId,
        message: `tool dispatch threw: ${safeErrorMessage(e)}`,
      });
    }
    try {
      provider.appendToolResults(results);
    } catch (e) {
      return fail({
        kind: "node-crash",
        retriability: "non-retriable",
        nodeId: config.nodeId,
        message: `provider.appendToolResults threw: ${safeErrorMessage(e)}`,
      });
    }
  }

  return fail({
    kind: "node-crash",
    nodeId: config.nodeId,
    message: `Tool-call iteration limit (${config.maxIterations}) reached`,
    retriability: "non-retriable",
  });
};

const parseFinalAnswer = <O>(
  text: string,
  config: ToolUseLoopConfig<O>,
  usage: TokenUsage,
  thinking: string | undefined,
): Result<LlmResponse<O>, FrameworkError> => {
  const stripped = stripCodeFences(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId: config.nodeId,
      message: `Not valid JSON (${msg}): ${text.slice(0, 200)}`,
      usage,
    });
  }
  const validated = config.schema.safeParse(parsed);
  if (!validated.success) {
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId: config.nodeId,
      message: `Schema validation failed: ${validated.error.message}`,
      usage,
    });
  }
  return ok({
    output: validated.data as O,
    ...usage,
    thinking,
    rawText: text,
  });
};
