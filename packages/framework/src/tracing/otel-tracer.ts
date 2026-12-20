/**
 * The OpenTelemetry adapter of the {@link Tracer} port: `ctx.tracer.withSpan`
 * opens a span on {@link fwTracer}, active for the duration of `fn`, so spans
 * opened inside it nest under it. A thrown error marks the span ERROR and the
 * original error is rethrown; success leaves the status unset.
 *
 * Telemetry never changes the outcome: when a span cannot be opened or
 * activated, `fn` runs untraced, exactly once on every path. A lost span warns
 * once per cause, then logs at debug, so a broken tracer cannot flood the log.
 */
import { context, trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import type { Tracer } from "../types/tracer.js";
import { fwTracer } from "./global-tracer.js";
import { AI_SPAN_TYPE } from "./semantic-conventions.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

const bestEffort = (operation: string, effect: () => void): void => {
  try {
    effect();
  } catch (error) {
    logFrameworkWithoutThrowing("debug", `[otelTracer] ${operation} failed: ${safeErrorMessage(error)}`);
  }
};

// Two steps, status first: a span whose exception cannot be recorded must still say ERROR.
const recordFailure = (span: Span, error: unknown): void => {
  bestEffort("error status", () => {
    span.setStatus({ code: SpanStatusCode.ERROR, message: safeErrorMessage(error) });
  });
  bestEffort("exception recording", () => {
    span.recordException(error instanceof Error ? error : safeErrorMessage(error));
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
    logFrameworkWithoutThrowing(warned.has(cause) ? "debug" : "warn", message);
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
