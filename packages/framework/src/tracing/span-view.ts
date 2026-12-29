import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

/** `span` with some fields read from `overrides`. The span itself stays as it was for its other readers. */
export const viewSpan = (span: ReadableSpan, overrides: Partial<ReadableSpan>): ReadableSpan =>
  new Proxy(span, {
    get: (target, prop, receiver) => Reflect.get(Object.hasOwn(overrides, prop) ? overrides : target, prop, receiver),
  });
