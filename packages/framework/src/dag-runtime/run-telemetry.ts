// Run-level telemetry: root-span lifecycle and observer run-start/run-end events,
// one span-close vocabulary shared by the orchestrator and `finalizeRunWithJudges`.

import { INVALID_SPAN_CONTEXT, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { match } from "ts-pattern";
import { fwTracer } from "../tracing/global-tracer.js";
import { fwLogger } from "../logger.js";
import { bestEffort, bestEffortLog } from "./best-effort.js";
import { dispatchEvent } from "../observer/dispatch.js";
import type { NodeContext } from "../types/node.js";
import type { DagDef } from "../types/dag.js";
import type { DagId, RunId } from "../types/ids.js";
import type { FrameworkError } from "../types/errors.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { type EvalJudgeResult, judgePassed } from "../nodes/eval-judge.js";
import type { DagRunMeta } from "./node-span.js";
import {
  AI_DAG_ID,
  AI_RUN_ID,
  AI_SPAN_TYPE,
  AI_ERROR_KIND,
  ERROR_KIND_EVAL_JUDGE_FAILED,
  ERROR_KIND_GUARDRAIL_FAILED,
  EVENT_NODE_INPUT,
  EVENT_NODE_OUTPUT,
  GEN_AI_AGENT_ID,
  GEN_AI_AGENT_NAME,
  GEN_AI_OPERATION_INVOKE_AGENT,
  GEN_AI_OPERATION_NAME,
  SPAN_TYPE_CHAIN,
} from "../tracing/semantic-conventions.js";

const FALLBACK_ROOT_SPAN = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);

/** Diagnostics are secondary to the modeled DAG outcome (see `best-effort.ts`). */
const bestEffortRootTelemetry = (operation: string, effect: () => void): void =>
  bestEffort("[runTelemetry]", operation, effect);

interface RunTelemetry {
  /** Emit `run-end` with elapsed `duration` and the supplied status. */
  readonly emitRunEnd: (status: "ok" | "error") => void;
}

/**
 * Emit `run-start` and return the matching `emitRunEnd`. Call before any code
 * path that could fail so observers always see a balanced start/end pair.
 */
export const beginRunTelemetry = (
  nodeCtx: NodeContext,
  dag: DagDef,
  opts: { readonly now?: (() => number) | undefined },
): RunTelemetry => {
  const nowFn = opts.now ?? Date.now;
  const runStart = nowFn();

  const emitRunEnd = (status: "ok" | "error"): void => {
    const endMs = nowFn();
    dispatchEvent(nodeCtx.observer, {
      type: "run-end",
      runId: nodeCtx.runId,
      dagId: dag.id,
      timestamp: new Date(endMs),
      duration: endMs - runStart,
      status,
    });
  };

  // A throwing `run-start` observer must not stop the caller receiving `emitRunEnd`.
  try {
    dispatchEvent(nodeCtx.observer, {
      type: "run-start",
      runId: nodeCtx.runId,
      dagId: dag.id,
      timestamp: new Date(nowFn()),
    });
  } catch (e) {
    bestEffortRootTelemetry("run-start failure log", () => {
      fwLogger().error("[runTelemetry] run-start dispatch threw:", e);
    });
  }

  return { emitRunEnd };
};

/**
 * A run is also a GenAI `invoke_agent` with the DAG id as agent id and name:
 * Azure AI Foundry lists a trace in its Traces view by exactly these.
 */
export const runSpanAttributes = (dagId: DagId, runId: RunId): Record<string, string> => ({
  [AI_SPAN_TYPE]: SPAN_TYPE_CHAIN,
  [AI_DAG_ID]: dagId,
  [AI_RUN_ID]: runId,
  [GEN_AI_OPERATION_NAME]: GEN_AI_OPERATION_INVOKE_AGENT,
  [GEN_AI_AGENT_ID]: dagId,
  [GEN_AI_AGENT_NAME]: dagId,
});

/** Open the per-run root span (`run:<dagId>`); the caller closes it via `closeRootSpan`. */
export const startRunSpan = async <T>(
  dag: DagDef,
  nodeCtx: NodeContext,
  fn: (rootSpan: Span) => Promise<T>,
): Promise<T> => {
  let callbackResult: Promise<T> | undefined;
  try {
    return await fwTracer().startActiveSpan(
      `run:${dag.id}`,
      { attributes: runSpanAttributes(dag.id, nodeCtx.runId) },
      (rootSpan: Span) => {
        bestEffortRootTelemetry("input event", () => {
          rootSpan.addEvent(EVENT_NODE_INPUT, {
            [AI_DAG_ID]: dag.id,
            [AI_RUN_ID]: nodeCtx.runId,
          });
        });
        callbackResult = Promise.resolve().then(() => fn(rootSpan));
        return callbackResult;
      },
    );
  } catch (error) {
    bestEffortLog(
      "debug",
      `[runTelemetry] span creation failed; DAG outcome remains authoritative: ${safeErrorMessage(error)}`,
    );
    return callbackResult ?? fn(FALLBACK_ROOT_SPAN);
  }
};

type RootSpanOutcome =
  | { readonly kind: "ok" }
  | {
      readonly kind: "ok-eval-failed";
      readonly failedCriteria: readonly string[];
      readonly evalJudgeResults: readonly EvalJudgeResult[];
    }
  | {
      readonly kind: "ok-guardrail-failed";
      readonly warnings: readonly string[];
    }
  | { readonly kind: "error"; readonly error: FrameworkError };

const closeOk = (rootSpan: Span): void => {
  bestEffortRootTelemetry("output event", () => {
    rootSpan.addEvent(EVENT_NODE_OUTPUT, { status: "ok" });
  });
};

/** Mark the run failed. The kind is always exported; the message only as far as the content gate allows. */
const failRootSpan = (rootSpan: Span, errorKind: string, message: string): void => {
  bestEffortRootTelemetry("root span status", () => {
    rootSpan.setStatus({ code: SpanStatusCode.ERROR, message });
  });
  bestEffortRootTelemetry("root span ai.error.kind", () => {
    rootSpan.setAttribute(AI_ERROR_KIND, errorKind);
  });
};

const closeEvalFailed = (
  rootSpan: Span,
  failedCriteria: readonly string[],
  evalJudgeResults: readonly EvalJudgeResult[],
): void => {
  failRootSpan(rootSpan, ERROR_KIND_EVAL_JUDGE_FAILED, `Eval-judge failed: ${failedCriteria.join(", ")}`);
  bestEffortRootTelemetry("eval output event", () => {
    rootSpan.addEvent(EVENT_NODE_OUTPUT, {
      status: "ok",
      evalJudgeFailed: "true",
      evalJudgeResults: JSON.stringify(evalJudgeResults),
    });
  });
};

const closeGuardrailFailed = (rootSpan: Span, warnings: readonly string[]): void => {
  failRootSpan(rootSpan, ERROR_KIND_GUARDRAIL_FAILED, `Guardrail failed: ${warnings.join("; ")}`);
  bestEffortRootTelemetry("guardrail output event", () => {
    rootSpan.addEvent(EVENT_NODE_OUTPUT, {
      status: "ok",
      guardrailWarnings: JSON.stringify(warnings),
    });
  });
};

const closeError = (rootSpan: Span, error: FrameworkError): void => {
  failRootSpan(rootSpan, error.kind, safeErrorMessage(error));
  bestEffortRootTelemetry("error output event", () => {
    rootSpan.addEvent(EVENT_NODE_OUTPUT, {
      status: "error",
      error: JSON.stringify(error),
    });
  });
};

/**
 * Best-effort status/event finalization. Every span operation is independent so
 * one hostile telemetry method cannot block later cleanup or replace the DAG outcome.
 */
export const closeRootSpan = (rootSpan: Span, outcome: RootSpanOutcome): void => {
  try {
    match(outcome)
      .with({ kind: "ok" }, () => closeOk(rootSpan))
      .with({ kind: "ok-eval-failed" }, ({ failedCriteria, evalJudgeResults }) =>
        closeEvalFailed(rootSpan, failedCriteria, evalJudgeResults),
      )
      .with({ kind: "ok-guardrail-failed" }, ({ warnings }) => closeGuardrailFailed(rootSpan, warnings))
      .with({ kind: "error" }, ({ error }) => closeError(rootSpan, error))
      .exhaustive();
  } catch (error) {
    bestEffortLog("debug", `[runTelemetry] outcome finalization failed: ${safeErrorMessage(error)}`);
  } finally {
    bestEffortRootTelemetry("span.end", () => rootSpan.end());
  }
};

/** The root-span outcome of a finalised `DagRunMeta`; eval-judge failure takes precedence over guardrail failure. */
export const outcomeFromMeta = (meta: DagRunMeta): RootSpanOutcome => {
  if (meta.evalJudgeFailed) {
    const failedCriteria = meta.evalJudgeResults
      .filter((r) => !judgePassed(r))
      .flatMap((r) => r.failedCriteria);
    return {
      kind: "ok-eval-failed",
      failedCriteria,
      evalJudgeResults: meta.evalJudgeResults,
    };
  }
  if (meta.guardrailFailed) {
    return { kind: "ok-guardrail-failed", warnings: meta.guardrailWarnings };
  }
  return { kind: "ok" };
};
