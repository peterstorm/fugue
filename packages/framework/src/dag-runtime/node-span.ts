// node-span.ts — the node OTel span wrapper and the pure guardrail classifier.
// `classifyGuardrailOutcome` has no OTel dependency; `withTracedNodeSpan` calls
// it so a failed guardrail tags the span it owns.

import { INVALID_SPAN_CONTEXT, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { fwTracer } from "../tracing/global-tracer.js";
import type { Result } from "../types/result.js";
import { err, ok } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import type { EvalJudgeResult } from "../nodes/eval-judge.js";
import type { ContentFilter } from "../tracing/content-filter.js";
import {
  AI_NODE_ID,
  AI_NODE_KIND,
  AI_SPAN_TYPE,
  AI_GUARDRAIL_PASSED,
  AI_NODE_SIDE_EFFECTS_KIND,
  AI_NODE_SIDE_EFFECTS_RESOURCE,
  AI_NODE_IDEMPOTENCY_KEY,
  EVENT_NODE_INPUT,
  EVENT_NODE_OUTPUT,
  NODE_KIND_TO_SPAN_TYPE,
  SPAN_TYPE_CHAIN,
  nodeSpanName,
} from "../tracing/semantic-conventions.js";
import { bestEffort, bestEffortLog } from "./best-effort.js";
import type { SideEffectProfile } from "../types/side-effects.js";
import { nodeId as brandNodeId } from "../types/ids.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";

/** Per-node guardrail outcome — pure data, no OTel coupling. */
export interface NodeSpanOutcome {
  readonly guardrailFailed: boolean;
  readonly guardrailWarnings: readonly string[];
}

export interface DagRunMeta {
  readonly guardrailFailed: boolean;
  readonly guardrailWarnings: readonly string[];
  readonly evalJudgeFailed: boolean;
  readonly evalJudgeResults: readonly EvalJudgeResult[];
}

export const EMPTY_OUTCOME: NodeSpanOutcome = {
  guardrailFailed: false,
  guardrailWarnings: [],
};

export const createDagRunMeta = (): DagRunMeta => ({
  guardrailFailed: false,
  guardrailWarnings: [],
  evalJudgeFailed: false,
  evalJudgeResults: [],
});

/** Diagnostics are secondary to the modeled node outcome (see `best-effort.ts`). */
const bestEffortTelemetry = (operation: string, effect: () => void): void =>
  bestEffort("[withTracedNodeSpan]", operation, effect);

const FALLBACK_NODE_SPAN = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);

/** Fold per-node outcomes into a fresh `DagRunMeta`, after `Promise.all`, so concurrent siblings never share a write. */
export const foldOutcomes = (
  meta: DagRunMeta,
  outcomes: readonly NodeSpanOutcome[],
): DagRunMeta => {
  if (outcomes.length === 0) return meta;
  const newWarnings = outcomes.flatMap((o) => o.guardrailWarnings);
  const anyFailed = outcomes.some((o) => o.guardrailFailed);
  if (!anyFailed && newWarnings.length === 0) return meta;
  return {
    ...meta,
    guardrailFailed: meta.guardrailFailed || anyFailed,
    guardrailWarnings: [...meta.guardrailWarnings, ...newWarnings],
  };
};

/** Only a `guardrail` node whose `result.value.passed` is false produces a failure outcome. */
export const classifyGuardrailOutcome = (
  kind: string,
  result: Result<unknown, FrameworkError>,
): NodeSpanOutcome => {
  if (!result.ok) return EMPTY_OUTCOME;
  if (kind !== "guardrail") return EMPTY_OUTCOME;
  if (
    result.value &&
    typeof result.value === "object" &&
    "passed" in result.value &&
    !(result.value as { passed: boolean }).passed
  ) {
    const warnings = ((result.value as { warnings?: string[] }).warnings) ?? [];
    return { guardrailFailed: true, guardrailWarnings: warnings };
  }
  return EMPTY_OUTCOME;
};

type TracedNodeOutcome = {
  readonly result: Result<unknown, FrameworkError>;
  readonly outcome: NodeSpanOutcome;
};

const baseSpanAttributes = (
  nodeId: string,
  kind: string,
  sideEffects: SideEffectProfile,
): Record<string, string> => {
  const attrs: Record<string, string> = {
    [AI_SPAN_TYPE]: NODE_KIND_TO_SPAN_TYPE[kind] ?? SPAN_TYPE_CHAIN,
    [AI_NODE_ID]: nodeId,
    [AI_NODE_KIND]: kind,
    [AI_NODE_SIDE_EFFECTS_KIND]: sideEffects.kind,
  };
  if (sideEffects.kind !== "none" && sideEffects.resource) {
    attrs[AI_NODE_SIDE_EFFECTS_RESOURCE] = sideEffects.resource;
  }
  return attrs;
};

// Fail closed: the idempotency key is the dedup signal for writes / external
// calls, so an extractor that throws aborts the node rather than risk a double write.
const evaluateIdempotencyKey = (
  nodeId: string,
  input: unknown,
  sideEffects: SideEffectProfile,
): Result<string | undefined, FrameworkError> => {
  if (
    (sideEffects.kind !== "writes" && sideEffects.kind !== "external-call") ||
    !sideEffects.idempotencyKey
  ) {
    return ok(undefined);
  }
  try {
    return ok(sideEffects.idempotencyKey(input));
  } catch (e) {
    const message = safeErrorMessage(e);
    bestEffortLog(
      "error",
      `[withTracedNodeSpan] idempotencyKey evaluation failed for node '${nodeId}': ${message}`,
    );
    return err({
      kind: "node-crash",
      nodeId: brandNodeId(nodeId),
      retriability: "non-retriable",
      message: `idempotencyKey extractor threw for node '${nodeId}': ${message}`,
    });
  }
};

const contentEventAttributes = (contentFilter: ContentFilter | null, value: unknown) =>
  contentFilter ? { data: contentFilter(JSON.stringify(value)) } : { data_redacted: "true" };

// A throwing node body becomes a retriable `node-crash`; the span carries the error status.
const recordNodeCrash = (span: Span, nodeId: string, error: unknown): TracedNodeOutcome => {
  const message = safeErrorMessage(error);
  const stack = safeErrorStack(error);
  bestEffortTelemetry("span.setStatus", () => {
    span.setStatus({ code: SpanStatusCode.ERROR, message });
  });
  return {
    result: err({
      kind: "node-crash" as const,
      nodeId: brandNodeId(nodeId),
      retriability: "retriable" as const,
      message,
      ...(stack ? { stack } : {}),
    }),
    outcome: EMPTY_OUTCOME,
  };
};

const recordNodeFailure = (
  span: Span,
  result: Extract<Result<unknown, FrameworkError>, { readonly ok: false }>,
): TracedNodeOutcome => {
  bestEffortTelemetry("span.setStatus", () => {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: safeErrorMessage(result.error),
    });
  });
  return { result, outcome: EMPTY_OUTCOME };
};

// Record the output event, then classify the result; a failed guardrail tags
// the span it owns (status + `ai.guardrail.passed=false`).
const recordNodeSuccess = (
  span: Span,
  kind: string,
  contentFilter: ContentFilter | null,
  result: Extract<Result<unknown, FrameworkError>, { readonly ok: true }>,
): TracedNodeOutcome => {
  bestEffortTelemetry("output event", () => {
    span.addEvent(EVENT_NODE_OUTPUT, contentEventAttributes(contentFilter, result.value));
  });
  const outcome = classifyGuardrailOutcome(kind, result);
  if (outcome.guardrailFailed) {
    bestEffortTelemetry("guardrail span status", () => {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: `Guardrail failed: ${outcome.guardrailWarnings.join("; ")}`,
      });
    });
    bestEffortTelemetry("guardrail span attribute", () => {
      span.setAttribute(AI_GUARDRAIL_PASSED, false);
    });
  }
  return { result, outcome };
};

// Run the node body inside an already-open span and always end it.
const executeNodeInSpan = async (
  span: Span,
  nodeId: string,
  kind: string,
  input: unknown,
  contentFilter: ContentFilter | null,
  fn: () => Promise<Result<unknown, FrameworkError>>,
): Promise<TracedNodeOutcome> => {
  bestEffortTelemetry("input event", () => {
    span.addEvent(EVENT_NODE_INPUT, contentEventAttributes(contentFilter, input));
  });

  try {
    let result: Result<unknown, FrameworkError>;
    try {
      result = await fn();
    } catch (error) {
      return recordNodeCrash(span, nodeId, error);
    }
    if (!result.ok) return recordNodeFailure(span, result);
    return recordNodeSuccess(span, kind, contentFilter, result);
  } finally {
    bestEffortTelemetry("span.end", () => span.end());
  }
};

/**
 * Wrap node execution in an OTel span that is ended before this resolves. Every
 * span mutation is best-effort: a throwing tracer never replaces the node outcome.
 */
export const withTracedNodeSpan = async (
  nodeId: string,
  kind: string,
  input: unknown,
  contentFilter: ContentFilter | null,
  sideEffects: SideEffectProfile,
  fn: () => Promise<Result<unknown, FrameworkError>>,
): Promise<{ result: Result<unknown, FrameworkError>; outcome: NodeSpanOutcome }> => {
  const attrs = baseSpanAttributes(nodeId, kind, sideEffects);
  const idempotencyKey = evaluateIdempotencyKey(nodeId, input, sideEffects);
  if (!idempotencyKey.ok) return { result: err(idempotencyKey.error), outcome: EMPTY_OUTCOME };
  if (idempotencyKey.value !== undefined) attrs[AI_NODE_IDEMPOTENCY_KEY] = idempotencyKey.value;

  const executeNode = (span: Span): Promise<TracedNodeOutcome> =>
    executeNodeInSpan(span, nodeId, kind, input, contentFilter, fn);

  let callbackResult: Promise<TracedNodeOutcome> | undefined;
  try {
    return await fwTracer().startActiveSpan(
      nodeSpanName(nodeId),
      { attributes: attrs },
      (span) => {
        callbackResult = executeNode(span);
        return callbackResult;
      },
    );
  } catch (error) {
    bestEffortLog(
      "debug",
      `[withTracedNodeSpan] span creation failed; node outcome remains authoritative: ${safeErrorMessage(error)}`,
    );
    return callbackResult ?? executeNode(FALLBACK_NODE_SPAN);
  }
};
