/**
 * The observability shell (adapters/observability.ts) over fake seams: no live
 * MLflow, no Azure, no global OpenTelemetry registration.
 */

import { describe, it, expect } from "bun:test";
import {
  BufferedObserver,
  FOUNDRY_EVENT_RUN_SUMMARY,
  IDENTITY_FILTER,
  NoopObserver,
  nonEmptyString,
  noopTracer,
  otelTracer,
  piiScrubber,
  type FoundryTelemetrySink,
  type ObserverEvent,
  type PersistencePolicy,
  type SpanExporter,
  type TracingConfig,
  type TracingHandle,
} from "@fuguejs/framework";
import { join } from "node:path";
import { z } from "zod";
import type { TokenCredential } from "@azure/identity";
import {
  SHUTDOWN_STEP_FAILED_PREFIX,
  TRACING_ON_MESSAGE,
  contentFilterOf,
  startObservability,
  type ObservabilitySeams,
} from "../observability.js";
import type { AppInsightsConnection } from "../app-insights-sink.js";
import type {
  AppInsightsConnectionString,
  ObservabilityPlan,
  SampleRatio,
  TrackingUri,
  TraceTarget,
} from "../../domain/observability-plan.js";
import type { LogPort } from "../../ports.js";

const CONNECTION_STRING = "InstrumentationKey=secret-ikey-0000;IngestionEndpoint=https://example.test/";
const nes = nonEmptyString;
const RESOURCE = { serviceName: nes("fugue-host") };

// The plan mints these brands after checking them; a hand-built test plan asserts them.
const CONNECTION = nes(CONNECTION_STRING) as AppInsightsConnectionString;
const MLFLOW: TraceTarget = { kind: "mlflow", trackingUri: nes("http://localhost:5000") as TrackingUri, experimentId: nes("0") };
const FOUNDRY: TraceTarget = { kind: "foundry", connectionString: CONNECTION, auth: "connection-string" };

type ExportingPlan = Extract<ObservabilityPlan, { kind: "exporting" }>;
const exporting = (targets: readonly [TraceTarget, ...TraceTarget[]], sampleRatio = 1): ExportingPlan => ({
  kind: "exporting",
  targets,
  sampleRatio: sampleRatio as SampleRatio,
  content: "redacted",
  ignored: [],
});

type LogLine = { level: "info" | "warn" | "error"; msg: string; data?: Record<string, unknown> };
const recordingLogger = () => {
  const lines: LogLine[] = [];
  const logger: LogPort = {
    info: (msg, data) => lines.push({ level: "info", msg, ...(data ? { data } : {}) }),
    warn: (msg, data) => lines.push({ level: "warn", msg, ...(data ? { data } : {}) }),
    error: (msg, data) => lines.push({ level: "error", msg, ...(data ? { data } : {}) }),
  };
  return { logger, lines };
};

const fakeExporter = (tag: string): SpanExporter =>
  ({ export: (_s: unknown, cb: (r: { code: number }) => void) => cb({ code: 0 }), shutdown: async () => {}, tag }) as unknown as SpanExporter;
const tagOf = (e: SpanExporter): string => (e as unknown as { tag: string }).tag;

const recordingSink = () => {
  const events: string[] = [];
  const order: string[] = [];
  const sink: FoundryTelemetrySink = {
    trackEvent: (e) => { events.push(e.name); },
    trackMetric: () => {},
    flush: async () => { order.push("sink.flush"); },
  };
  return { sink, events, order };
};

/** Seams over fakes; `initTracing` records its config and never touches the global OTel API. */
const fakeSeams = (sink: FoundryTelemetrySink, order: string[] = []) => {
  const configs: TracingConfig[] = [];
  const seams: ObservabilitySeams = {
    initTracing: async (config) => {
      configs.push(config);
      return {
        policy: config.policy,
        shutdown: async () => { order.push("tracing.shutdown"); },
        flush: async () => {},
        exporterFailures: () => null,
      } as unknown as TracingHandle;
    },
    mlflowExporter: () => fakeExporter("mlflow"),
    credential: () => ({ getToken: async () => null }) as unknown as TokenCredential,
    foundryExporter: () => fakeExporter("foundry"),
    foundrySink: () => sink,
  };
  return { seams, configs };
};

const isExporterList = (exporter: TracingConfig["exporter"]): exporter is readonly [SpanExporter, ...SpanExporter[]] =>
  Array.isArray(exporter);
const exportersOf = (config: TracingConfig): string[] =>
  (isExporterList(config.exporter) ? [...config.exporter] : [config.exporter]).map(tagOf);

/** One run's events: node `n` attempted `attempts` times (more than once is a retry). */
const runOf = (runId: string, status: "ok" | "error", attempts = 1): readonly ObserverEvent[] =>
  [
    { type: "run-start", runId, dagId: "d", timestamp: new Date() },
    ...Array.from({ length: attempts }, () => ({ type: "node-start", runId, dagId: "d", nodeId: "n", kind: "llm", timestamp: new Date() })),
    { type: "run-end", runId, dagId: "d", status, duration: 5, timestamp: new Date() },
  ] as unknown as readonly ObserverEvent[];

/** Packages in `packages` that a fresh process holds after importing `entry` (a path from this file). */
const loadedAfterImport = async (entry: string, packages: readonly string[]): Promise<readonly string[]> => {
  const script = `await import(${JSON.stringify(join(__dirname, entry))});
    const loaded = Object.keys(require.cache);
    process.stdout.write(JSON.stringify({ total: loaded.length, hits: ${JSON.stringify(packages)}.filter((p) => loaded.some((f) => f.includes("/node_modules/" + p + "/"))) }));`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`import of ${entry} exited ${code}: ${stderr}`);
  const report = z.object({ total: z.number().min(100), hits: z.array(z.string()) }).parse(JSON.parse(stdout));
  return report.hits;
};

describe("the Azure SDKs load only for a Foundry target (ADR-0047)", () => {
  const AZURE_SDKS = ["@azure/identity", "applicationinsights", "@azure/monitor-opentelemetry"];

  it("importing the host loads none of them", async () => {
    // `hono` is the control: a package the host does load, seen by the same probe.
    expect(await loadedAfterImport("../../index.ts", ["hono", ...AZURE_SDKS])).toEqual(["hono"]);
  });

  it("an entra-id Foundry target builds on the real SDKs", async () => {
    const { logger, lines } = recordingLogger();
    const { initTracing } = fakeSeams(recordingSink().sink).seams;
    const entra: TraceTarget = {
      kind: "foundry",
      // The real exporter refuses a key that is not a UUID.
      connectionString: nes("InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://example.test/") as AppInsightsConnectionString,
      auth: "entra-id",
    };
    const runtime = await startObservability(exporting([entra]), RESOURCE, logger, { initTracing });
    expect(lines.filter((l) => l.level === "error")).toEqual([]);
    expect(runtime.backends).toEqual(["foundry"]);
  });
});

describe("startObservability — off", () => {
  it("runs untraced and builds nothing", async () => {
    const { logger, lines } = recordingLogger();
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability({ kind: "off", ignored: [] }, RESOURCE, logger, seams);

    expect(runtime.tracer).toBe(noopTracer);
    expect(runtime.observer).toBeInstanceOf(NoopObserver);
    expect(runtime.contentFilter).toBeNull();
    expect(runtime.backends).toEqual([]);
    expect(configs).toEqual([]);
    expect(lines.map((l) => l.level)).toEqual(["info"]);
  });

  it("warns about settings without effect, each with why", async () => {
    const { logger, lines } = recordingLogger();
    const ignored = [
      { setting: "APPLICATIONINSIGHTS_CONNECTION_STRING", reason: "backend-not-selected" },
      { setting: "OTEL_EXPORTER_OTLP_ENDPOINT", reason: "not-a-host-setting" },
    ] as const;
    await startObservability({ kind: "off", ignored }, RESOURCE, logger);
    expect(lines.find((l) => l.level === "warn")?.data).toEqual({ ignored });
  });
});

describe("startObservability — exporting", () => {
  it("MLflow alone: OTel tracer, one exporter, no domain-event layer, the resource passed through", async () => {
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability(exporting([MLFLOW]), RESOURCE, recordingLogger().logger, seams);

    expect(runtime.tracer).toBe(otelTracer);
    expect(runtime.observer).toBeInstanceOf(NoopObserver);
    expect(runtime.backends).toEqual(["mlflow"]);
    expect(exportersOf(configs[0]!)).toEqual(["mlflow"]);
    expect(configs[0]!.resource).toEqual(RESOURCE);
  });

  it("MLflow beside Foundry: both exporters in plan order, and Foundry's event layer", async () => {
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability(exporting([FOUNDRY, MLFLOW]), RESOURCE, recordingLogger().logger, seams);

    expect(runtime.backends).toEqual(["foundry", "mlflow"]);
    expect(exportersOf(configs[0]!)).toEqual(["foundry", "mlflow"]);
    expect(runtime.observer).toBeInstanceOf(BufferedObserver);
  });

  it("one policy decides for spans and events: at ratio 0 an ok run emits no events, an error run its summary", async () => {
    const recorded = recordingSink();
    const { seams, configs } = fakeSeams(recorded.sink);
    const runtime = await startObservability(exporting([FOUNDRY], 0), RESOURCE, recordingLogger().logger, seams);
    const spanPolicy: PersistencePolicy = configs[0]!.policy;

    for (const event of runOf("run-ok", "ok")) runtime.observer.observe(event);
    expect(recorded.events).toEqual([]);
    expect(spanPolicy.shouldFlush({ runId: "run-ok", status: "ok", totalDuration: 5, nodeCount: 1, retryCount: 0, freshnessViolationCount: 0, humanInterventionCount: 0, routeDecisionCount: 0 })).toBe(false);

    for (const event of runOf("run-error", "error")) runtime.observer.observe(event);
    expect(recorded.events).toContain(FOUNDRY_EVENT_RUN_SUMMARY);
    await runtime.shutdown();
  });

  it("at ratio 0 a retried run is kept on both channels: its summary is emitted and its spans flush", async () => {
    const recorded = recordingSink();
    const { seams, configs } = fakeSeams(recorded.sink);
    const runtime = await startObservability(exporting([FOUNDRY], 0), RESOURCE, recordingLogger().logger, seams);
    for (const event of runOf("run-retry", "ok", 2)) runtime.observer.observe(event);
    expect(recorded.events).toContain(FOUNDRY_EVENT_RUN_SUMMARY);
    expect(configs[0]!.policy.shouldFlush({ runId: "run-retry", status: "ok", totalDuration: 5, nodeCount: 1, retryCount: 1, freshnessViolationCount: 0, humanInterventionCount: 0, routeDecisionCount: 0 })).toBe(true);
    await runtime.shutdown();
  });

  /** Start one Foundry target under `auth`, counting credentials built and recording the connections handed out. */
  const credentialProbe = async (auth: "entra-id" | "connection-string") => {
    const recorded = recordingSink();
    const { seams } = fakeSeams(recorded.sink);
    const credential = { getToken: async () => null } as unknown as TokenCredential;
    let built = 0;
    const seen: AppInsightsConnection[] = [];
    await startObservability(exporting([{ kind: "foundry", connectionString: CONNECTION, auth }]), RESOURCE, recordingLogger().logger, {
      ...seams,
      credential: () => { built++; return credential; },
      foundryExporter: (connection) => { seen.push(connection); return fakeExporter("foundry"); },
      foundrySink: (connection) => { seen.push(connection); return recorded.sink; },
    });
    return { built, seen, credential };
  };

  it("an entra-id Foundry target builds ONE credential, shared by its exporter and its sink", async () => {
    const { built, seen, credential } = await credentialProbe("entra-id");
    expect(built).toBe(1);
    expect(seen.map((c) => (c.auth === "entra-id" ? c.credential : undefined))).toEqual([credential, credential]);
  });

  it("a connection-string Foundry target builds no credential", async () => {
    const { built, seen } = await credentialProbe("connection-string");
    expect(built).toBe(0);
    expect(seen.map((c) => c.auth)).toEqual(["connection-string", "connection-string"]);
  });

  it("says it is on with the message the observability smoke reads, naming the backends", async () => {
    const { logger, lines } = recordingLogger();
    const { seams } = fakeSeams(recordingSink().sink);
    await startObservability(exporting([MLFLOW, FOUNDRY]), RESOURCE, logger, seams);
    expect(TRACING_ON_MESSAGE).toBe("Tracing on");
    expect(lines.find((l) => l.msg === TRACING_ON_MESSAGE)?.data?.backends).toEqual(["mlflow", "foundry"]);
  });

  it("maps the content mode onto the span content filter", () => {
    expect(contentFilterOf("redacted")).toBeNull();
    expect(contentFilterOf("pii-scrubbed")).toBe(piiScrubber);
    expect(contentFilterOf("full")).toBe(IDENTITY_FILTER);
  });

  it.each(["redacted", "pii-scrubbed", "full"] as const)("%s: the exporters and the runs get the same filter", async (content) => {
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const plan = { ...exporting([MLFLOW]), content };
    const runtime = await startObservability(plan, RESOURCE, recordingLogger().logger, seams);
    expect(configs[0]?.contentFilter).toBe(contentFilterOf(content));
    expect(runtime.contentFilter).toBe(contentFilterOf(content));
  });
});

describe("startObservability — degradation never stops the host", () => {
  it("a Foundry exporter that cannot be built drops Foundry only; MLflow keeps exporting", async () => {
    const { logger, lines } = recordingLogger();
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability(exporting([MLFLOW, FOUNDRY]), RESOURCE, logger, {
      ...seams,
      foundryExporter: () => { throw new Error("azure exporter boom"); },
    });

    expect(runtime.backends).toEqual(["mlflow"]);
    expect(exportersOf(configs[0]!)).toEqual(["mlflow"]);
    expect(runtime.observer).toBeInstanceOf(NoopObserver);
    expect(lines.some((l) => l.level === "error" && l.data?.backend === "foundry")).toBe(true);
  });

  it("a Foundry sink that cannot be built drops the whole Foundry leg, exporter included", async () => {
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability(exporting([FOUNDRY, MLFLOW]), RESOURCE, recordingLogger().logger, {
      ...seams,
      foundrySink: () => { throw new Error("sink boom"); },
    });

    expect(runtime.backends).toEqual(["mlflow"]);
    expect(exportersOf(configs[0]!)).toEqual(["mlflow"]);
  });

  it("runs untraced when no backend can be built", async () => {
    const { logger, lines } = recordingLogger();
    const { seams, configs } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability(exporting([FOUNDRY]), RESOURCE, logger, {
      ...seams,
      foundryExporter: () => { throw new Error("boom"); },
    });

    expect(runtime.tracer).toBe(noopTracer);
    expect(configs).toEqual([]);
    expect(lines.at(-1)?.level).toBe("error");
  });

  it("runs untraced when the pipeline cannot start", async () => {
    const { logger, lines } = recordingLogger();
    const { seams } = fakeSeams(recordingSink().sink);
    const runtime = await startObservability(exporting([MLFLOW]), RESOURCE, logger, {
      ...seams,
      initTracing: async () => { throw new Error("sdk boom"); },
    });

    expect(runtime.tracer).toBe(noopTracer);
    expect(runtime.backends).toEqual([]);
    expect(lines.at(-1)?.level).toBe("error");
  });

  it("never logs the connection string", async () => {
    const { logger, lines } = recordingLogger();
    const { seams } = fakeSeams(recordingSink().sink);
    await startObservability(exporting([FOUNDRY]), RESOURCE, logger, {
      ...seams,
      foundryExporter: () => { throw new Error("boom"); },
    });
    expect(JSON.stringify(lines)).not.toContain("secret-ikey");
  });
});

describe("startObservability — shutdown", () => {
  it("drains spans before events, and a failing step neither stops the next nor rejects", async () => {
    const recorded = recordingSink();
    const { seams } = fakeSeams(recorded.sink, recorded.order);
    const { logger, lines } = recordingLogger();
    const runtime = await startObservability(exporting([FOUNDRY]), RESOURCE, logger, {
      ...seams,
      initTracing: async (config) => ({
        policy: config.policy,
        shutdown: async () => { recorded.order.push("tracing.shutdown"); throw new Error("flush boom"); },
        flush: async () => {},
        exporterFailures: () => null,
      }) as unknown as TracingHandle,
    });

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(recorded.order).toEqual(["tracing.shutdown", "sink.flush"]);
    expect(SHUTDOWN_STEP_FAILED_PREFIX).toBe("Observability shutdown:");
    expect(lines.some((l) => l.level === "warn" && l.msg.startsWith(SHUTDOWN_STEP_FAILED_PREFIX) && l.msg.includes("trace flush"))).toBe(true);
  });

  it("a sink flush that throws is logged and shutdown still resolves", async () => {
    const order: string[] = [];
    const sink: FoundryTelemetrySink = {
      trackEvent: () => {},
      trackMetric: () => {},
      flush: async () => { throw new Error("ingestion unreachable"); },
    };
    const { seams } = fakeSeams(sink, order);
    const { logger, lines } = recordingLogger();
    const runtime = await startObservability(exporting([FOUNDRY]), RESOURCE, logger, seams);

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(order).toEqual(["tracing.shutdown"]);
    expect(lines.some((l) => l.level === "warn" && l.msg.includes("Application Insights flush"))).toBe(true);
  });

  it("drains once: a second shutdown awaits the first instead of draining again", async () => {
    const recorded = recordingSink();
    const { seams } = fakeSeams(recorded.sink, recorded.order);
    const runtime = await startObservability(exporting([FOUNDRY]), RESOURCE, recordingLogger().logger, seams);

    await Promise.all([runtime.shutdown(), runtime.shutdown()]);
    await runtime.shutdown();
    expect(recorded.order).toEqual(["tracing.shutdown", "sink.flush"]);
  });
});
