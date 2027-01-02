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
import { NO_TOKENS, addUsage, pickUsage, totalTokens } from "../types/token-usage.js";
import type { NodeContext } from "../types/node.js";
import { ensureToolEffects, ensureToolNames } from "./tools.js";
import { toolLoopTurnMeterOf } from "./tool-turn-meter.js";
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

/** Time budget left for one provider turn, derived from the loop deadline. */
export interface ToolTurnOptions {
  /** Milliseconds until the loop's total deadline; absent when unlimited. */
  readonly remainingMs: number | undefined;
}

/** Provider-specific adapter between its SDK wire format and the loop types. */
export interface ToolLoopProvider {
  /** Execute one LLM turn: SDK call, timeout, abort detection and span. */
  call(turn: number, options: ToolTurnOptions): Promise<Result<TurnResult, FrameworkError>>;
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
  /** Undo wire-only normalisation on the parsed final answer before Zod validates it. */
  readonly normalizeParsed?: ((value: unknown) => unknown) | undefined;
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
  warnUnattributed = true,
): FrameworkError => {
  const own = usageOfError(e);
  if (e.kind !== "node-crash" && e.kind !== "transient" && e.kind !== "aborted" && e.kind !== "llm-output-invalid" && e.kind !== "retry-exhausted") {
    if (warnUnattributed && totalTokens(prior) > 0) {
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
  { nodeId, model, tools, deadlineMs, signal }: Pick<
    ToolUseLoopConfig<unknown>, "nodeId" | "model" | "tools" | "deadlineMs" | "signal"
  >,
  ctx: NodeContext,
  remainingMs: number | undefined,
): Promise<FrameworkError | undefined> => {
  const crash = (what: string, e: unknown): FrameworkError => ({
    kind: "node-crash",
    retriability: "non-retriable",
    nodeId,
    message: `${what} threw: ${safeErrorMessage(e)}`,
  });
  const aborted = (): boolean => signal?.aborted === true || ctx.signal?.aborted === true;
  let results: Awaited<ReturnType<typeof dispatchToolCallsWithSpans>>;
  if (remainingMs === undefined) {
    const dispatchSignal = signal ?? ctx.signal;
    try {
      results = await dispatchToolCallsWithSpans(toolCalls, tools, ctx, {
        nodeId,
        model,
        ...(dispatchSignal === undefined ? {} : { signal: dispatchSignal }),
      });
    } catch (e) {
      return crash("tool dispatch", e);
    }
  } else if (remainingMs <= 0) {
    return aborted()
      ? { kind: "aborted", reason: "signal" }
      : { kind: "transient", nodeId, message: `Total deadline of ${deadlineMs}ms exceeded during tool dispatch` };
  } else {
    const controller = new AbortController();
    let deadlineFired = false;
    const onAbort = (): void => { controller.abort(); };
    const parents = [signal, ctx.signal].filter((entry): entry is AbortSignal => entry !== undefined);
    for (const parent of parents) {
      if (parent.aborted) controller.abort();
      else parent.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      deadlineFired = true;
      controller.abort();
    }, Math.max(1, Math.ceil(remainingMs)));
    const abortPromise = new Promise<"aborted">((resolve) => {
      if (controller.signal.aborted) resolve("aborted");
      else controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    const pending = dispatchToolCallsWithSpans(toolCalls, tools, ctx, {
      nodeId,
      model,
      signal: controller.signal,
    });
    try {
      const outcome = await Promise.race([
        pending.then((value) => ({ kind: "results" as const, value })),
        abortPromise.then(() => ({ kind: "aborted" as const })),
      ]);
      if (outcome.kind === "aborted") {
        void pending.then(
          () => undefined,
          (error: unknown) => logFrameworkWithoutThrowing(
            "debug",
            "llm.tool-dispatch-abandoned-at-deadline",
            { nodeId, error: safeErrorMessage(error) },
          ),
        );
        if (aborted()) return { kind: "aborted", reason: "signal" };
        return deadlineFired
          ? { kind: "transient", nodeId, message: `Total deadline of ${deadlineMs}ms exceeded during tool dispatch` }
          : { kind: "aborted", reason: "signal" };
      }
      results = outcome.value;
    } catch (e) {
      return crash("tool dispatch", e);
    } finally {
      clearTimeout(timer);
      for (const parent of parents) parent.removeEventListener("abort", onAbort);
    }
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
  const turnUsages: TokenUsage[] = [];
  let lastThinking: string | undefined;
  const nowFn = config.now ?? Date.now;
  const deadline = config.deadlineMs !== undefined ? nowFn() + config.deadlineMs : Infinity;
  const corr = { nodeId, runId: ctx.runId, dagId: ctx.dagId } as const;
  const meter = toolLoopTurnMeterOf(ctx);
  // Every terminal error carries the usage accumulated when it fires. A meter
  // settles each turn, so prior turns are already attributed and need no
  // unattributed-usage warning.
  const fail = (error: FrameworkError, warnUnattributed = meter === undefined): Result<never, FrameworkError> =>
    err(withAccumulatedUsage(error, accumulated, corr, warnUnattributed));

  for (let turn = 0; turn < config.maxIterations; turn++) {
    const refusal = turnRefusal(turn, nowFn() >= deadline, config, ctx);
    if (refusal !== undefined) return fail(refusal);
    if (meter !== undefined) {
      const admitted = await meter.admit(turn);
      if (!admitted.ok) return fail(admitted.error, false);
    }
    const remainingMs = Number.isFinite(deadline) ? deadline - nowFn() : undefined;

    const turnResult = await provider.call(turn, { remainingMs });
    if (!turnResult.ok) {
      if (meter !== undefined) {
        const settled = await meter.settle(turn, {
          usage: usageOfError(turnResult.error),
          outcome: turnResult.error.kind,
        });
        if (!settled.ok) return fail(settled.error, false);
      }
      return fail(turnResult.error, meter === undefined);
    }
    const { toolCalls, textContent, thinking } = turnResult.value;
    const turnUsage = pickUsage(turnResult.value);
    accumulated = addUsage(accumulated, turnUsage);
    turnUsages.push(turnUsage);
    if (thinking) lastThinking = thinking;
    if (meter !== undefined) {
      const settled = await meter.settle(turn, { usage: turnUsage, outcome: "success" });
      if (!settled.ok) return fail(settled.error, false);
    }

    if (toolCalls.length === 0) {
      if (textContent === undefined) {
        return fail({ kind: "node-crash", retriability: "retriable", nodeId, message: "Final turn had no text content to parse" });
      }
      const parsed = parseFinalAnswer(
        textContent,
        config,
        totalTokens(accumulated) === 0 ? undefined : accumulated,
        lastThinking,
        config.normalizeParsed,
      );
      // `parseFinalAnswer` already stamped the accumulated usage on a failure.
      if (!parsed.ok) return parsed;
      return ok({ ...parsed.value, turns: turnUsages });
    }
    const remainingForTools = Number.isFinite(deadline) ? deadline - nowFn() : undefined;
    const toolFailure = await runToolCalls(provider, toolCalls, config, ctx, remainingForTools);
    if (toolFailure !== undefined) return fail(toolFailure, meter === undefined);
  }

  return fail({
    kind: "node-crash",
    nodeId,
    message: `Tool-call iteration limit (${config.maxIterations}) reached`,
    retriability: "non-retriable",
  });
};

type NodeCrash = Extract<FrameworkError, { kind: "node-crash" }>;
type LlmOutputInvalid = Extract<FrameworkError, { kind: "llm-output-invalid" }>;

/**
 * Validate an already-parsed candidate answer against `schema`, preserving
 * token usage on failure and catching synchronous throws from schema transforms.
 */
export const validateFinalAnswer = <O>(
  parsed: unknown,
  rawText: string,
  { nodeId, schema }: Pick<ToolUseLoopConfig<O>, "nodeId" | "schema">,
  usage: TokenUsage | undefined,
  thinking: string | undefined,
  normalizeParsed?: (value: unknown) => unknown,
): Result<LlmResponse<O>, NodeCrash | LlmOutputInvalid> => {
  const usageSpread = usage === undefined ? {} : { usage };
  let validated: z.ZodSafeParseResult<O>;
  try {
    const candidate = normalizeParsed === undefined ? parsed : normalizeParsed(parsed);
    validated = schema.safeParse(candidate);
  } catch (e) {
    // The author's own code, such as a transform, can throw.
    const stack = safeErrorStack(e);
    return err({
      kind: "node-crash",
      retriability: "retriable",
      nodeId,
      message: `Schema validation threw: ${safeErrorMessage(e)}`,
      ...usageSpread,
      ...(stack === undefined ? {} : { stack }),
    });
  }
  if (!validated.success) {
    return err({
      kind: "llm-output-invalid",
      nodeId,
      message: `Schema validation failed: ${validated.error.message}`,
      ...usageSpread,
    });
  }
  return ok({ output: validated.data, ...(usage ?? NO_TOKENS), thinking, rawText });
};

/**
 * Read a model's written answer: JSON, with or without a code fence, that fits
 * the schema. A failure carries the `usage` it is given: the tokens were spent.
 * `undefined` means that none was reported; a failure then has no `usage` field,
 * and an answer counts zero.
 */
export const parseFinalAnswer = <O>(
  text: string,
  cfg: Pick<ToolUseLoopConfig<O>, "nodeId" | "schema">,
  usage: TokenUsage | undefined,
  thinking: string | undefined,
  normalizeParsed?: (value: unknown) => unknown,
): Result<LlmResponse<O>, NodeCrash | LlmOutputInvalid> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFences(text));
  } catch (e) {
    return err({
      kind: "llm-output-invalid",
      nodeId: cfg.nodeId,
      message: `Not valid JSON (${safeErrorMessage(e)}): ${text.slice(0, 200)}`,
      ...(usage === undefined ? {} : { usage }),
    });
  }
  return validateFinalAnswer(parsed, text, cfg, usage, thinking, normalizeParsed);
};
