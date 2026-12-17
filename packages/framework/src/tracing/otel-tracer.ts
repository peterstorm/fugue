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
 * Telemetry never changes the outcome: when the tracer cannot open or activate
 * a span, `fn` runs without one, and `fn` runs exactly once on every path.
 * Every span call after `fn` returns is best-effort, so a faulty tracer cannot
 * turn a success into a failure or mask the real error.
 *
 * Running untraced is a lost span, so it is a warning — once per cause, then
 * debug, so a broken tracer on a hot path cannot flood the log. Failures to
 * end a span or record an exception stay at debug.
 */
import { context, trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import type { Tracer } from "../types/tracer.js";
import { fwTracer } from "./global-tracer.js";
import { AI_SPAN_TYPE } from "./semantic-conventions.js";
import { fwLogger } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

const logWithoutThrowing = (level: "warn" | "debug", message: string): void => {
  try {
    fwLogger()[level](message);
  } catch {
    // A diagnostic cannot become a failure of the traced work.
  }
};

const bestEffort = (operation: string, effect: () => void): void => {
  try {
    effect();
  } catch (error) {
    logWithoutThrowing("debug", `[otelTracer] ${operation} failed: ${safeErrorMessage(error)}`);
  }
};

const recordFailure = (span: Span, error: unknown): void => {
  bestEffort("exception recording", () => {
    span.recordException(error instanceof Error ? error : safeErrorMessage(error));
    span.setStatus({ code: SpanStatusCode.ERROR, message: safeErrorMessage(error) });
  });
};

/** Why a span was lost. */
type UntracedCause = "open" | "activate";

/**
 * A tracer with its own once-per-cause warning memory. The process uses the
 * one {@link otelTracer}; tests build their own so the memory starts empty.
 */
export const createOtelTracer = (): Tracer => {
  const warned = new Set<UntracedCause>();
  const reportUntraced = (cause: UntracedCause, message: string): void => {
    logWithoutThrowing(warned.has(cause) ? "debug" : "warn", message);
    warned.add(cause);
  };

  const openSpan = (name: string, spanType: string): Span | null => {
    try {
      return fwTracer().startSpan(name, { attributes: { [AI_SPAN_TYPE]: spanType } });
    } catch (error) {
      reportUntraced("open", `[otelTracer] span '${name}' could not be opened; running untraced: ${safeErrorMessage(error)}`);
      return null;
    }
  };

  return {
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
          reportUntraced(
            "activate",
            `[otelTracer] span '${name}' could not be activated; running untraced: ${safeErrorMessage(error)}`,
          );
          return fn();
        }
        recordFailure(span, error);
        throw error;
      } finally {
        if (invoked) bestEffort("span.end", () => span.end());
      }
    },
  };
};

export const otelTracer: Tracer = createOtelTracer();
