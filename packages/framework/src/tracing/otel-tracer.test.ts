import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { context, SpanStatusCode, type Tracer as OtelTracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { otelTracer } from "./otel-tracer.js";
import { setFrameworkTracer, __resetFrameworkTracer } from "./global-tracer.js";
import { AI_SPAN_TYPE } from "./semantic-conventions.js";

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
});

afterAll(() => {
  context.disable();
  __resetFrameworkTracer();
});

beforeEach(() => {
  exporter.reset();
  setFrameworkTracer(provider.getTracer("otel-tracer-test"));
});

describe("otelTracer.withSpan", () => {
  it("returns fn's value and records one ended span with the span type", async () => {
    const value = await otelTracer.withSpan("audit.write", "tool", async () => 42);

    expect(value).toBe(42);
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("audit.write");
    expect(spans[0]!.attributes[AI_SPAN_TYPE]).toBe("tool");
    expect(spans[0]!.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("makes its span the parent of spans opened inside fn", async () => {
    await otelTracer.withSpan("outer", "chain", async () => {
      await otelTracer.withSpan("inner", "tool", async () => undefined);
    });

    const byName = new Map(exporter.getFinishedSpans().map((s) => [s.name, s]));
    const outer = byName.get("outer")!;
    const inner = byName.get("inner")!;
    expect(inner.spanContext().traceId).toBe(outer.spanContext().traceId);
    expect(inner.parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
  });

  it("rethrows the original error and marks the span ERROR with the exception", async () => {
    const boom = new Error("boom");

    await expect(otelTracer.withSpan("failing", "tool", async () => { throw boom; })).rejects.toBe(boom);

    const [span] = exporter.getFinishedSpans();
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.status.message).toBe("boom");
    expect(span!.events.some((e) => e.name === "exception")).toBe(true);
  });

  it("runs fn exactly once, untraced, when the tracer cannot open a span", async () => {
    const broken = { startSpan: () => { throw new Error("tracer down"); } } as unknown as OtelTracer;
    setFrameworkTracer(broken);
    let calls = 0;

    const value = await otelTracer.withSpan("untraced", "tool", async () => { calls++; return "done"; });

    expect(value).toBe("done");
    expect(calls).toBe(1);
  });

  it("runs fn exactly once when the opened span cannot be ended", async () => {
    const real = provider.getTracer("otel-tracer-test");
    const endless = {
      startSpan: (...args: Parameters<OtelTracer["startSpan"]>) => {
        const span = real.startSpan(...args);
        span.end = () => { throw new Error("end failed"); };
        return span;
      },
    } as unknown as OtelTracer;
    setFrameworkTracer(endless);
    let calls = 0;

    const value = await otelTracer.withSpan("unendable", "tool", async () => { calls++; return 7; });

    expect(value).toBe(7);
    expect(calls).toBe(1);
  });
});
