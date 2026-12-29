import { describe, it, expect } from "bun:test";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { trace } from "@opentelemetry/api";
import { normalizeExporter, initTracing, tracingResourceAttributes } from "./init.js";
import { asNonEmptyString, type NonEmptyString } from "../types/non-empty-string.js";
import { CompositeSpanExporter } from "./composite-exporter.js";
import { alwaysOn } from "../observer/policy.js";

const fakeExporter = (tag: string): SpanExporter => ({
  // tag carried so identity assertions read clearly in failures.
  export: (_s: ReadableSpan[], cb: (r: ExportResult) => void) =>
    cb({ code: ExportResultCode.SUCCESS }),
  shutdown: async () => {},
  forceFlush: async () => {},
  __tag: tag,
}) as SpanExporter & { __tag: string };

describe("normalizeExporter", () => {
  it("returns a single exporter as-is (no Composite wrapper)", () => {
    const exp = fakeExporter("single");
    const result = normalizeExporter(exp);
    // Byte-for-byte: the exact same instance flows through (SC-006).
    expect(result).toBe(exp);
    expect(result).not.toBeInstanceOf(CompositeSpanExporter);
  });

  it("unwraps a one-element list to the bare exporter (no Composite wrapper) — SC-006", () => {
    const exp = fakeExporter("only");
    const result = normalizeExporter([exp]);
    // The critical guarantee: [x] is identical to passing x directly.
    expect(result).toBe(exp);
    expect(result).not.toBeInstanceOf(CompositeSpanExporter);
  });

  it("wraps a list of two-or-more in a CompositeSpanExporter (FR-002)", () => {
    const a = fakeExporter("a");
    const b = fakeExporter("b");
    const result = normalizeExporter([a, b]);
    expect(result).toBeInstanceOf(CompositeSpanExporter);
  });

  it("wraps three exporters in a CompositeSpanExporter", () => {
    const result = normalizeExporter([
      fakeExporter("a"),
      fakeExporter("b"),
      fakeExporter("c"),
    ]);
    expect(result).toBeInstanceOf(CompositeSpanExporter);
  });

  it("rejects an empty list with a clear boundary error", () => {
    expect(() => normalizeExporter([])).toThrow(/empty exporter list/i);
  });

  it("the composite from [a,b] fans out to both children", async () => {
    const calls: string[] = [];
    const make = (tag: string): SpanExporter => ({
      export: (_s, cb) => {
        calls.push(tag);
        cb({ code: ExportResultCode.SUCCESS });
      },
      shutdown: async () => {},
      forceFlush: async () => {},
    });
    const composite = normalizeExporter([make("a"), make("b")]);
    await new Promise<void>((resolve) =>
      composite.export([], () => resolve()),
    );
    expect(calls.sort()).toEqual(["a", "b"]);
  });
});

describe("initTracing — lifecycle", () => {
  it("builds a handle with processor/policy/flush/shutdown intact for a single exporter", async () => {
    const policy = alwaysOn();
    const handle = await initTracing({ exporter: fakeExporter("single"), policy, contentFilter: null });
    try {
      expect(handle.processor).toBeDefined();
      expect(handle.policy).toBe(policy);
      await expect(handle.flush()).resolves.toBeUndefined();
    } finally {
      await handle.shutdown();
    }
  });

  it("wires a CompositeSpanExporter into the processor for a multi-exporter config", async () => {
    const policy = alwaysOn();
    const handle = await initTracing({
      exporter: [fakeExporter("a"), fakeExporter("b")],
      policy, contentFilter: null,
    });
    try {
      // The processor holds the normalized exporter; flush/shutdown must work.
      await expect(handle.flush()).resolves.toBeUndefined();
    } finally {
      await handle.shutdown();
    }
  });

  it("exporterFailures() is null for a single exporter (no Composite, nothing to fan out)", async () => {
    const handle = await initTracing({ exporter: fakeExporter("single"), policy: alwaysOn(), contentFilter: null });
    try {
      expect(handle.exporterFailures()).toBeNull();
    } finally {
      await handle.shutdown();
    }
  });

  it("exporterFailures() surfaces the Composite's per-child counts for a multi-exporter config", async () => {
    // For a multi-backend config the handle exposes one failure counter per
    // child (index-aligned), starting at zero, so a health/diagnostics surface
    // can observe a degrading-but-constructed backend (FR-026: never gates
    // readiness, but must be observable beyond the exporter's rate-limited logs).
    // The counters' increment-on-failure behaviour is covered exhaustively in
    // composite-exporter.test.ts; here we assert init wires the accessor through.
    const handle = await initTracing({
      exporter: [fakeExporter("a"), fakeExporter("b"), fakeExporter("c")],
      policy: alwaysOn(), contentFilter: null,
    });
    try {
      const counts = handle.exporterFailures();
      expect(counts).not.toBeNull();
      expect(counts).toEqual([
        { index: 0, failures: 0 },
        { index: 1, failures: 0 },
        { index: 2, failures: 0 },
      ]);
    } finally {
      await handle.shutdown();
    }
  });

  it("rejects an empty exporter list (defense-in-depth at the untyped boundary)", async () => {
    // The public `exporter` type is a non-empty tuple, so `[]` is a compile
    // error at literal call sites. A dynamically-built list (built by the app bootstrap)
    // crosses an untyped boundary — modelled here with a cast — where `[]`
    // could slip through; the runtime guard must still reject it.
    const dynamicEmpty = [] as unknown as readonly [SpanExporter, ...SpanExporter[]];
    await expect(
      initTracing({ exporter: dynamicEmpty, policy: alwaysOn(), contentFilter: null }),
    ).rejects.toThrow(/empty exporter list/i);
  });
});

const nes = (s: string): NonEmptyString => asNonEmptyString(s)!;

describe("tracing resource", () => {
  it("names the service, keeps further attributes, and service.name cannot be overridden by them", () => {
    expect(
      tracingResourceAttributes({
        serviceName: nes("fugue-host"),
        // The type forbids this key; the cast models an untyped caller the runtime still guards against.
        attributes: { "service.name": "impostor", "fugue.tenant": "lead" } as unknown as Record<string, string>,
      }),
    ).toEqual({ "service.name": "fugue-host", "fugue.tenant": "lead" });
  });

  it("stamps every exported span with the configured resource", async () => {
    const exported: ReadableSpan[] = [];
    const capturing: SpanExporter = {
      export: (spans, cb) => {
        exported.push(...spans);
        cb({ code: ExportResultCode.SUCCESS });
      },
      shutdown: async () => {},
    };
    const handle = await initTracing({
      exporter: capturing,
      policy: alwaysOn(), contentFilter: null,
      resource: { serviceName: nes("fugue-host"), attributes: { "fugue.tenant": "lead" } },
    });
    try {
      trace.getTracer("resource-test").startSpan("probe").end();
      await handle.flush();
      const probe = exported.find((s) => s.name === "probe");
      expect(probe?.resource.attributes["service.name"]).toBe("fugue-host");
      expect(probe?.resource.attributes["fugue.tenant"]).toBe("lead");
    } finally {
      await handle.shutdown();
    }
  });
});

/** An exporter that keeps every span it is handed. */
const capturingExporter = (): { exporter: SpanExporter; exported: ReadableSpan[] } => {
  const exported: ReadableSpan[] = [];
  return {
    exported,
    exporter: {
      export: (spans, cb) => { exported.push(...spans); cb({ code: ExportResultCode.SUCCESS }); },
      shutdown: async () => {},
    },
  };
};

describe("initTracing lifecycle", () => {
  it("a pipeline started after another one shut down receives the spans", async () => {
    const first = await initTracing({ exporter: fakeExporter("first"), policy: alwaysOn(), contentFilter: null });
    await first.shutdown();

    const { exporter: capturing, exported } = capturingExporter();
    const second = await initTracing({ exporter: capturing, policy: alwaysOn(), contentFilter: null });
    try {
      trace.getTracer("lifecycle-test").startSpan("after-restart").end();
      await second.flush();
      expect(exported.map((s) => s.name)).toContain("after-restart");
    } finally {
      await second.shutdown();
    }
  });

  it("a shutdown that rejects still releases the globals, so the next pipeline receives the spans", async () => {
    const failing = await initTracing({
      exporter: {
        export: (_spans, cb) => cb({ code: ExportResultCode.SUCCESS }),
        shutdown: async () => { throw new Error("final flush failed"); },
      },
      policy: alwaysOn(), contentFilter: null,
    });
    await expect(failing.shutdown()).rejects.toThrow();

    const { exporter: capturing, exported } = capturingExporter();
    const next = await initTracing({ exporter: capturing, policy: alwaysOn(), contentFilter: null });
    try {
      trace.getTracer("lifecycle-test").startSpan("after-failed-shutdown").end();
      await next.flush();
      expect(exported.map((s) => s.name)).toContain("after-failed-shutdown");
    } finally {
      await next.shutdown();
    }
  });

  it("shutting an old handle down again leaves the newer pipeline's registrations alone", async () => {
    const first = await initTracing({ exporter: fakeExporter("first"), policy: alwaysOn(), contentFilter: null });
    await first.shutdown();

    const { exporter: capturing, exported } = capturingExporter();
    const second = await initTracing({ exporter: capturing, policy: alwaysOn(), contentFilter: null });
    try {
      await first.shutdown(); // a repeated drain from an old exit path
      trace.getTracer("lifecycle-test").startSpan("still-live").end();
      await second.flush();
      expect(exported.map((s) => s.name)).toContain("still-live");
    } finally {
      await second.shutdown();
    }
  });
});
