/**
 * The OpenTelemetry adapter of the {@link Tracer} port: `ctx.tracer.withSpan`
 * opens a real span on the framework tracer ({@link fwTracer}), active for the
 * duration of `fn`, so spans opened inside it (LLM calls, capability calls,
 * host audit records) nest under it in the run's trace.
 *
 * The span carries `ai.span.type` = the caller's span type. A thrown error is
 * recorded on the span and the span marked ERROR; the ORIGINAL error is
 * rethrown. Success leaves the status unset, per OTel convention.
 *
 * Telemetry never changes the outcome: when the tracer cannot open a span,
 * `fn` runs without one, and `fn` runs exactly once on every path. Every span
 * call after `fn` returns is best-effort, so a faulty tracer cannot turn a
 * success into a failure or mask the real error.
 */
import { context, trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import type { Tracer } from "../types/tracer.js";
import { fwTracer } from "./global-tracer.js";
import { AI_SPAN_TYPE } from "./semantic-conventions.js";
import { fwLogger } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

const logWithoutThrowing = (message: string): void => {
  try {
    fwLogger().debug(message);
  } catch {
    // A diagnostic cannot become a failure of the traced work.
  }
};

const bestEffort = (operation: string, effect: () => void): void => {
  try {
    effect();
  } catch (error) {
    logWithoutThrowing(`[otelTracer] ${operation} failed: ${safeErrorMessage(error)}`);
  }
};

const openSpan = (name: string, spanType: string): Span | null => {
  try {
    return fwTracer().startSpan(name, { attributes: { [AI_SPAN_TYPE]: spanType } });
  } catch (error) {
    logWithoutThrowing(`[otelTracer] span '${name}' could not be opened; running untraced: ${safeErrorMessage(error)}`);
    return null;
  }
};

const recordFailure = (span: Span, error: unknown): void => {
  bestEffort("exception recording", () => {
    span.recordException(error instanceof Error ? error : safeErrorMessage(error));
    span.setStatus({ code: SpanStatusCode.ERROR, message: safeErrorMessage(error) });
  });
};

export const otelTracer: Tracer = {
  withSpan: async <T>(name: string, spanType: string, fn: () => Promise<T>): Promise<T> => {
    const span = openSpan(name, spanType);
    if (span === null) return fn();

    let invoked = false;
    const run = (): Promise<T> => {
      invoked = true;
      return fn();
    };
    try {
      return await context.with(trace.setSpan(context.active(), span), run);
    } catch (error) {
      if (!invoked) {
        // The context manager failed before `fn` started: run it untraced.
        bestEffort("span.end", () => span.end());
        logWithoutThrowing(`[otelTracer] span '${name}' could not be activated; running untraced: ${safeErrorMessage(error)}`);
        return fn();
      }
      recordFailure(span, error);
      throw error;
    } finally {
      if (invoked) bestEffort("span.end", () => span.end());
    }
  },
};
