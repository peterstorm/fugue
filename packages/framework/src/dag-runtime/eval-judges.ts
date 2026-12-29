// Eval-judge runner called after a successful DAG run, one OTel span per judge.
// LLM errors (`skipped-llm-failure`) and caught exceptions (`crash`) both fail
// quality gating closed without erasing the DAG output.

import { type Span, SpanStatusCode } from "@opentelemetry/api";
import type { EvalJudgeNodeDef, EvalJudgeResult } from "../nodes/eval-judge.js";
import { judgePassed, judgeCrashed } from "../types/eval-judge.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { crashResult } from "../nodes/eval-judge.js";
import type { NodeContext } from "../types/node.js";
import type { DagDef } from "../types/dag.js";
import { fwLogger } from "../logger.js";
import { fwTracer } from "../tracing/global-tracer.js";
import { resolveContentFilter } from "../tracing/content-filter.js";
import {
  AI_EVAL_JUDGE_OUTCOME,
  AI_EVAL_JUDGE_SCORE,
  AI_SPAN_TYPE,
  EVENT_NODE_INPUT,
  EVENT_NODE_OUTPUT,
  SPAN_TYPE_TOOL,
} from "../tracing/semantic-conventions.js";
import { type DagRunMeta } from "./node-span.js";
import { closeRootSpan, outcomeFromMeta } from "./run-telemetry.js";
import type { NodeId } from "../types/ids.js";
import { bestEffort as sharedBestEffort } from "./best-effort.js";

// An inline type import keeps run-dag-stateful ↔ eval-judges out of the module graph's cycles.
type BackgroundResult = import("./run-dag-stateful.js").BackgroundResult;

/** Judge telemetry must never replace the judge's modeled outcome. */
const bestEffort = (action: () => void): void =>
  sharedBestEffort("[eval-judges]", "judge diagnostic", action);

const reportJudgeCrash = (
  judge: EvalJudgeNodeDef,
  ctx: NodeContext,
  cause: unknown,
  span?: Span,
): EvalJudgeResult => {
  const message = safeErrorMessage(cause);
  const diagnostic = `[eval-judge:${judge.id}] Unexpected error: ${message}`;
  bestEffort(() => ctx.logger.error(diagnostic));
  if (span) bestEffort(() => span.setStatus({ code: SpanStatusCode.ERROR, message: diagnostic }));
  return crashResult(message);
};

const executeJudge = async (
  judge: EvalJudgeNodeDef,
  dagInput: unknown,
  dagOutput: unknown,
  nodeOutputs: ReadonlyMap<NodeId, unknown>,
  ctx: NodeContext,
  span?: Span,
): Promise<EvalJudgeResult> => {
  let result: EvalJudgeResult;
  try {
    const judgeInput = { dagInput, dagOutput, nodeOutputs: Object.fromEntries(nodeOutputs) };
    if (span) {
      bestEffort(() => {
        const filter = resolveContentFilter(ctx);
        span.addEvent(EVENT_NODE_INPUT, filter
          ? { data: filter(JSON.stringify({ ...judgeInput, criteria: judge.config.criteria })) }
          : { data_redacted: "true", criteria: JSON.stringify(judge.config.criteria) });
      });
    }
    result = await judge.run(judgeInput, dagOutput, ctx);
  } catch (cause) {
    result = reportJudgeCrash(judge, ctx, cause, span);
  }

  if (span) {
    bestEffort(() => span.addEvent(EVENT_NODE_OUTPUT, { data: JSON.stringify(result) }));
    bestEffort(() => span.setAttributes({
      [AI_EVAL_JUDGE_OUTCOME]: result.outcome,
      ...(result.score === null ? {} : { [AI_EVAL_JUDGE_SCORE]: result.score }),
    }));
    if (!judgePassed(result)) {
      bestEffort(() => span.setStatus({
        code: SpanStatusCode.ERROR,
        message: `${result.outcome}: score=${result.score ?? "null"}. ${result.reason}`,
      }));
    }
    bestEffort(() => span.end());
  }
  return result;
};

export const runEvalJudges = async (
  judges: readonly EvalJudgeNodeDef[],
  dagInput: unknown,
  dagOutput: unknown,
  nodeOutputs: ReadonlyMap<NodeId, unknown>,
  ctx: NodeContext,
): Promise<EvalJudgeResult[]> =>
  Promise.all(
    judges.map(async (judge): Promise<EvalJudgeResult> => {
      let callbackResult: Promise<EvalJudgeResult> | undefined;
      try {
        return await fwTracer().startActiveSpan(
          `eval-judge:${judge.id}`,
          { attributes: { [AI_SPAN_TYPE]: SPAN_TYPE_TOOL } },
          (span) => {
            callbackResult = executeJudge(judge, dagInput, dagOutput, nodeOutputs, ctx, span);
            return callbackResult;
          },
        );
      } catch (cause) {
        bestEffort(() => ctx.logger.warn(
          `[eval-judge:${judge.id}] tracing unavailable; judge outcome remains authoritative: ${safeErrorMessage(cause)}`,
        ));
        return callbackResult ?? executeJudge(judge, dagInput, dagOutput, nodeOutputs, ctx);
      }
    }),
  );

/**
 * Run eval judges (if any), fold results into `meta`, close the root span with
 * the matching outcome and emit `run-end("ok")`.
 */
export const finalizeRunWithJudges = async (
  rootSpan: Span,
  dag: DagDef,
  input: unknown,
  output: unknown,
  nodeOutputs: ReadonlyMap<NodeId, unknown>,
  nodeCtx: NodeContext,
  meta: DagRunMeta,
  emitRunEnd: (status: "ok" | "error") => void,
): Promise<DagRunMeta> => {
  let updatedMeta = meta;
  if (dag.evalJudges?.length) {
    const evalJudgeResults = await runEvalJudges(dag.evalJudges, input, output, nodeOutputs, nodeCtx);
    updatedMeta = { ...meta, evalJudgeResults, evalJudgeFailed: evalJudgeResults.some((r) => !judgePassed(r)) };
  }
  closeRootSpan(rootSpan, outcomeFromMeta(updatedMeta));
  emitRunEnd("ok");
  return updatedMeta;
};

/**
 * Wrap `finalize` so a rejection still closes the root span and emits
 * `run-end("error")`. Each cleanup step is fenced independently; otherwise the
 * span leaks open and BufferedObserver retains the run buffer until its TTL.
 */
export const runFinalizeInBackground = (
  finalize: () => Promise<DagRunMeta>,
  rootSpan: Span,
  emitRunEnd: (status: "ok" | "error") => void,
): Promise<BackgroundResult> =>
  finalize()
    .then((meta): BackgroundResult => ({
      judgesPassed: !meta.evalJudgeFailed,
      judgesCrashed: meta.evalJudgeResults?.some(judgeCrashed) ?? false,
      meta,
    }))
    .catch((cause): BackgroundResult => {
      const logCleanupFailure = (message: string, error: unknown): void =>
        bestEffort(() => fwLogger().error(message, safeErrorMessage(error)));
      const cleanup = (step: () => void, failure: string): void => {
        try {
          step();
        } catch (error) {
          logCleanupFailure(`[runDagStateful] ${failure}:`, error);
        }
      };
      logCleanupFailure("[runDagStateful] background finalize failed:", cause);
      cleanup(
        () => rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: safeErrorMessage(cause) }),
        "rootSpan.setStatus threw during background-finalize error cleanup",
      );
      cleanup(
        () => rootSpan.end(),
        "rootSpan.end threw during background-finalize error cleanup (span will leak until TTL eviction)",
      );
      cleanup(() => emitRunEnd("error"), "emitRunEnd threw during background-finalize error cleanup");
      return {
        judgesPassed: false,
        judgesCrashed: true,
        meta: { guardrailFailed: false, guardrailWarnings: [], evalJudgeFailed: true, evalJudgeResults: [] },
      };
    });
