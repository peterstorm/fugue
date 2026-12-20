/**
 * Capability tracing — opt-in OTel span wrapping for capability method calls:
 * capability and method name, duration, error status on `Result` Err or a
 * throw, and caller-extracted attributes. Callers wrap a handle with
 * `withTracedCapability`; the framework never auto-wraps.
 *
 * @satisfies ADR-0051 Phase 4 — Automatic OTel span wrapping at capability boundary
 */

import { trace, SpanStatusCode } from "@opentelemetry/api";
import type { Span, Tracer as OtelTracer } from "@opentelemetry/api";
import type { CapabilityHandle } from "../types/capability-handle.js";
import type { Capability } from "../types/node.js";
import { fwLogger } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

const FUGUE_CAPABILITY_NAME = "fugue.capability.name";
const FUGUE_CAPABILITY_METHOD = "fugue.capability.method";
const FUGUE_CAPABILITY_ERROR_KIND = "fugue.capability.error_kind";

/** A broken logger must never replace the real capability result or error. */
const bestEffortLog = (message: string): void => {
  try {
    fwLogger().debug(message);
  } catch {
    // A broken logger must not replace the primary capability outcome.
  }
};

/**
 * Run a span mutation for its side effect only. Telemetry is not part of the
 * capability contract, so a throwing `Span` (double-end guard, throwing span
 * processor) is logged and discarded — the same invariant as
 * `dag-runtime/node-span.ts`'s `bestEffortTelemetry`.
 */
const bestEffortTelemetry = (operation: string, effect: () => void): void => {
  try {
    effect();
  } catch (error) {
    bestEffortLog(
      `[withTracedCapability] ${operation} failed: ${safeErrorMessage(error)}`,
    );
  }
};

/** Structural: a `{ ok: false }` Result. */
const isErrResult = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "ok" in value &&
  (value as { ok: unknown }).ok === false;

/** End the span for a returned value, tagging an `{ ok: false }` Result as an error. */
const finishSpan = <T>(span: Span, value: T): T => {
  if (isErrResult(value)) {
    const errKind = (value as { error: { kind?: string } }).error?.kind ?? "unknown";
    bestEffortTelemetry("err-result span tagging", () => {
      span.setAttribute(FUGUE_CAPABILITY_ERROR_KIND, errKind);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errKind });
    });
  }
  bestEffortTelemetry("span.end", () => span.end());
  return value;
};

/** End the span for a thrown capability error and rethrow the original error. */
const finalizeThrownSpan = (span: Span, error: unknown): never => {
  const message = safeErrorMessage(error);
  bestEffortTelemetry("thrown-error span status", () => {
    span.setStatus({ code: SpanStatusCode.ERROR, message });
    span.recordException(error instanceof Error ? error : new Error(message));
  });
  bestEffortTelemetry("span.end", () => span.end());
  throw error;
};

export interface TracedCapabilityOpts {
  /** OTel tracer name used for span creation. Defaults to "fugue.capability". */
  readonly tracerName?: string;

  /** Explicit OTel tracer; when provided, `tracerName` is ignored (tests, multi-provider setups). */
  readonly tracer?: OtelTracer;

  /** Extracts extra span attributes from method arguments, before each invocation. */
  readonly extractAttributes?: (
    method: string,
    args: unknown[],
  ) => Record<string, string | number | boolean>;
}

// A buggy extractor must not crash the call, but leaves a diagnosable event on the span.
const addCustomAttributes = (
  span: Span,
  extractAttributes: NonNullable<TracedCapabilityOpts["extractAttributes"]>,
  methodName: string,
  args: unknown[],
): void => {
  try {
    const attrs = extractAttributes(methodName, args);
    bestEffortTelemetry("custom attributes", () => {
      for (const [k, v] of Object.entries(attrs)) {
        span.setAttribute(k, v);
      }
    });
  } catch (extractError) {
    bestEffortTelemetry("attribute-extraction failure event", () => {
      span.addEvent("fugue.capability.attribute_extraction_failed", {
        message: safeErrorMessage(extractError),
      });
    });
  }
};

const invokeInSpan = (
  span: Span,
  target: object,
  method: Function,
  args: unknown[],
): unknown => {
  try {
    const result = method.apply(target, args);
    if (result && typeof result === "object" && "then" in result) {
      return (result as Promise<unknown>).then(
        (resolved) => finishSpan(span, resolved),
        (error) => finalizeThrownSpan(span, error),
      );
    }
    return finishSpan(span, result);
  } catch (error) {
    return finalizeThrownSpan(span, error);
  }
};

const tracedMethod = (
  otelTracer: OtelTracer,
  capName: string,
  opts: TracedCapabilityOpts,
  target: object,
  method: Function,
  methodName: string,
) =>
  (...args: unknown[]) =>
    otelTracer.startActiveSpan(`${capName}.${methodName}`, (span) => {
      bestEffortTelemetry("base attributes", () => {
        span.setAttribute(FUGUE_CAPABILITY_NAME, capName);
        span.setAttribute(FUGUE_CAPABILITY_METHOD, methodName);
      });

      if (opts.extractAttributes) addCustomAttributes(span, opts.extractAttributes, methodName, args);

      return invokeInSpan(span, target, method, args);
    });

/**
 * Wrap a capability client's function-valued properties in
 * `{capabilityName}.{methodName}` spans. A returned (or resolved) `{ ok: false }`
 * Result marks the span errored with its error kind; any other failure
 * convention traces as OK.
 *
 * Contract: wrapped methods run with `this` bound to the unwrapped client, so a
 * class-based client calling siblings via `this` bypasses tracing for those calls.
 *
 * @example
 * ```ts
 * const tracedPg = withTracedCapability(createPgAdapter({ connectionString: "..." }));
 * // tracedPg.client.query() now creates a "db.query" span
 * ```
 */
export const withTracedCapability = <K extends Capability>(
  handle: CapabilityHandle<K>,
  opts: TracedCapabilityOpts = {},
): CapabilityHandle<K> => {
  const tracerName = opts.tracerName ?? "fugue.capability";
  const otelTracer = opts.tracer ?? trace.getTracer(tracerName);
  const capName = handle.name as string;

  const tracedClient = new Proxy(handle.client as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return tracedMethod(otelTracer, capName, opts, target, value, String(prop));
    },
  }) as typeof handle.client;

  return {
    ...handle,
    client: tracedClient,
  };
};
