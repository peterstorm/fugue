import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "bun:test";
import { context, SpanStatusCode, type Tracer as OtelTracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { createOtelTracer, otelTracer } from "./otel-tracer.js";
import { setFrameworkLogger, __resetFrameworkLogger } from "../logger.js";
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

  it("runs fn exactly once, untraced, and ends the span when the span cannot be activated", async () => {
    const real = provider.getTracer("otel-tracer-test");
    let ended = 0;
    setFrameworkTracer({
      startSpan: (...args: Parameters<OtelTracer["startSpan"]>) => {
        const span = real.startSpan(...args);
        span.end = () => { ended++; };
        return span;
      },
    } as unknown as OtelTracer);
    const original = context.with.bind(context);
    context.with = (() => { throw new Error("context manager down"); }) as typeof context.with;
    let calls = 0;
    try {
      const value = await otelTracer.withSpan("unactivatable", "tool", async () => { calls++; return "ran"; });
      expect(value).toBe("ran");
    } finally {
      context.with = original;
    }
    expect(calls).toBe(1);
    expect(ended).toBe(1);
  });

  it("rethrows the original error when recording it on the span fails", async () => {
    const real = provider.getTracer("otel-tracer-test");
    const unrecordable = {
      startSpan: (...args: Parameters<OtelTracer["startSpan"]>) => {
        const span = real.startSpan(...args);
        span.recordException = () => { throw new Error("recording failed"); };
        return span;
      },
    } as unknown as OtelTracer;
    setFrameworkTracer(unrecordable);
    const original = new Error("the real failure");
    let calls = 0;

    await expect(
      otelTracer.withSpan("unrecordable", "tool", async () => { calls++; throw original; }),
    ).rejects.toBe(original);
    expect(calls).toBe(1);
  });
});

describe("otelTracer diagnostics", () => {
  const recordingLogger = () => {
    const lines: { level: string; message: string }[] = [];
    const at = (level: string) => (message: string) => { lines.push({ level, message }); };
    setFrameworkLogger({ debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") });
    return lines;
  };

  afterEach(() => {
    __resetFrameworkLogger();
  });

  it("warns the first time a span cannot be opened, then logs further losses at debug", async () => {
    const lines = recordingLogger();
    setFrameworkTracer({ startSpan: () => { throw new Error("tracer down"); } } as unknown as OtelTracer);
    const tracer = createOtelTracer();

    await tracer.withSpan("a", "tool", async () => undefined);
    await tracer.withSpan("b", "tool", async () => undefined);

    const untraced = lines.filter((l) => l.message.includes("could not be opened"));
    expect(untraced.map((l) => l.level)).toEqual(["warn", "debug"]);
  });

  it("a span that cannot be ended is a debug line, not a warning", async () => {
    const lines = recordingLogger();
    const real = provider.getTracer("otel-tracer-test");
    setFrameworkTracer({
      startSpan: (...args: Parameters<OtelTracer["startSpan"]>) => {
        const span = real.startSpan(...args);
        span.end = () => { throw new Error("end failed"); };
        return span;
      },
    } as unknown as OtelTracer);

    await createOtelTracer().withSpan("unendable", "tool", async () => undefined);

    expect(lines.filter((l) => l.message.includes("span.end")).map((l) => l.level)).toEqual(["debug"]);
  });
});
