/**
 * The observability shell: builds what an {@link ObservabilityPlan} describes
 * and hands the host the three things a run needs — the `Tracer`, the
 * domain-event `Observer` and the span `ContentFilter` — plus one shutdown that
 * drains everything.
 *
 * - Every planned target gets its exporter: MLflow (OTLP) and/or Azure AI
 *   Foundry (Application Insights). With both, the framework fans every span
 *   out to each, so MLflow keeps working beside Foundry.
 * - Foundry also gets the domain-event layer: the run-summary observer over an
 *   Application Insights sink, inside a `BufferedObserver` sharing the trace
 *   tail-sampler's policy, so a discarded trace leaves no events behind.
 * - One policy instance decides for both: errors and retries are always kept,
 *   the rest by `ratio(sampleRatio)`, a per-run decision both sides agree on.
 *
 * Observability never stops the host. A target whose exporter (or sink) cannot
 * be built is dropped with an error log, and the rest keep exporting; if none
 * remains, or the pipeline cannot start, the host runs untraced and says so.
 * Configuration mistakes are not handled here: the config parse refuses them
 * at boot (`observabilityIssues`).
 */

import { DefaultAzureCredential } from "@azure/identity";
import {
  BufferedObserver,
  FoundryRunSummaryObserver,
  IDENTITY_FILTER,
  NoopObserver,
  anyOf,
  createAzureMonitorExporter,
  createMlflowExporter,
  errorOnly,
  hadRetry,
  initTracing,
  noopTracer,
  otelTracer,
  piiScrubber,
  ratio,
  safeErrorMessage,
  type ContentFilter,
  type FoundryTelemetrySink,
  type Observer,
  type PersistencePolicy,
  type SpanExporter,
  type Tracer,
  type TracingHandle,
  type TracingResource,
} from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { LogPort } from "../ports.js";
import type { ObservabilityPlan, TraceBackend, TraceContent, TraceTarget } from "../domain/observability-plan.js";
import { createAppInsightsSink } from "./app-insights-sink.js";

type MlflowTarget = Extract<TraceTarget, { kind: "mlflow" }>;
type FoundryTarget = Extract<TraceTarget, { kind: "foundry" }>;

/** What the host wires into every run, and how to drain it. */
export type ObservabilityRuntime = Readonly<{
  tracer: Tracer;
  observer: Observer;
  contentFilter: ContentFilter | null;
  /** The backends actually exporting — fewer than planned when one could not be built; `[]` when untraced. */
  backends: readonly TraceBackend[];
  /** Flush and stop spans, then domain events. Never rejects; each failure is logged. */
  shutdown: () => Promise<void>;
}>;

/** The effectful constructors, replaceable so tests need no live MLflow, Azure or global OTel. */
export type ObservabilitySeams = Readonly<{
  initTracing: typeof initTracing;
  mlflowExporter: (target: MlflowTarget) => SpanExporter;
  foundryExporter: (target: FoundryTarget) => SpanExporter;
  foundrySink: (target: FoundryTarget, resource: TracingResource) => FoundryTelemetrySink;
}>;

const defaultSeams: ObservabilitySeams = {
  initTracing,
  mlflowExporter: (target) => createMlflowExporter({ url: target.trackingUri, experimentId: target.experimentId }),
  foundryExporter: (target) =>
    createAzureMonitorExporter({
      auth:
        target.auth === "entra-id"
          ? { connectionString: target.connectionString, credential: new DefaultAzureCredential() }
          : { connectionString: target.connectionString },
    }),
  foundrySink: createAppInsightsSink,
};

/** What span events may carry, as the framework's content filter (`null` redacts). */
export const contentFilterOf = (content: TraceContent): ContentFilter | null =>
  match(content)
    .with("redacted", () => null)
    .with("pii-scrubbed", () => piiScrubber)
    .with("full", () => IDENTITY_FILTER)
    .exhaustive();

const UNTRACED: ObservabilityRuntime = {
  tracer: noopTracer,
  observer: new NoopObserver(),
  contentFilter: null,
  backends: [],
  shutdown: async () => {},
};

/** One target's built parts: its exporter and, for Foundry, its event sink. */
type BuiltTarget = Readonly<{ backend: TraceBackend; exporter: SpanExporter; sink: FoundryTelemetrySink | null }>;

const buildTarget = (
  target: TraceTarget,
  resource: TracingResource,
  seams: ObservabilitySeams,
  logger: LogPort,
): BuiltTarget | null => {
  try {
    return match(target)
      .with({ kind: "mlflow" }, (t): BuiltTarget => ({ backend: "mlflow", exporter: seams.mlflowExporter(t), sink: null }))
      .with({ kind: "foundry" }, (t): BuiltTarget => {
        // Exporter and sink together or neither: a Foundry leg without its
        // events (or events without spans) would be half a backend.
        const exporter = seams.foundryExporter(t);
        return { backend: "foundry", exporter, sink: seams.foundrySink(t, resource) };
      })
      .exhaustive();
  } catch (error) {
    logger.error(`Tracing to ${target.kind} disabled: its exporter could not be built; other backends continue`, {
      backend: target.kind,
      error: safeErrorMessage(error),
    });
    return null;
  }
};

/** Run one shutdown step; a failure is logged and never stops the next. */
const step = async (logger: LogPort, what: string, effect: () => void | Promise<void>): Promise<void> => {
  try {
    await effect();
  } catch (error) {
    logger.warn(`Observability shutdown: ${what} failed`, { error: safeErrorMessage(error) });
  }
};

/** The domain-event layer: the observer every run reports to, and how to drain it. */
type EventLayer = Readonly<{ observer: Observer; drain: (logger: LogPort) => Promise<void> }>;

const NO_EVENTS: EventLayer = { observer: new NoopObserver(), drain: async () => {} };

/**
 * Foundry's event layer: the run-summary observer over `sink`, inside a
 * `BufferedObserver` sharing the span tail-sampler's `policy`, so a discarded
 * trace leaves no events behind.
 */
const foundryEvents = (sink: FoundryTelemetrySink, policy: PersistencePolicy): EventLayer => {
  const summaries = new FoundryRunSummaryObserver(sink);
  const buffered = new BufferedObserver(summaries, policy);
  return {
    observer: buffered,
    drain: async (logger) => {
      await step(logger, "domain-event observer close", () => {
        buffered.close();
        summaries.close();
      });
      await step(logger, "Application Insights flush", () => sink.flush());
    },
  };
};

const warnIgnored = (plan: ObservabilityPlan, logger: LogPort): void => {
  if (plan.ignored.length > 0) {
    logger.warn("Observability settings ignored: their backend is not in OBSERVABILITY_TRACE_BACKENDS", {
      ignored: plan.ignored,
    });
  }
};

/**
 * Start what `plan` describes. `resource` names this process on every span
 * (`service.name`, and e.g. the tenant a worker serves).
 */
export const startObservability = async (
  plan: ObservabilityPlan,
  resource: TracingResource,
  logger: LogPort,
  seams: Partial<ObservabilitySeams> = {},
): Promise<ObservabilityRuntime> => {
  warnIgnored(plan, logger);
  if (plan.kind === "off") {
    logger.info("Tracing off: OBSERVABILITY_TRACE_BACKENDS is not set");
    return UNTRACED;
  }

  const effective = { ...defaultSeams, ...seams };
  const built = plan.targets.flatMap((target) => {
    const parts = buildTarget(target, resource, effective, logger);
    return parts === null ? [] : [parts];
  });
  const [first, ...rest] = built;
  if (first === undefined) {
    logger.error("Tracing off: no planned backend could be built");
    return UNTRACED;
  }

  const policy = anyOf(errorOnly(), hadRetry(), ratio(plan.sampleRatio));
  let tracing: TracingHandle;
  try {
    tracing = await effective.initTracing({
      exporter: [first.exporter, ...rest.map((b) => b.exporter)],
      policy,
      resource,
    });
  } catch (error) {
    logger.error("Tracing off: the tracing pipeline could not start", { error: safeErrorMessage(error) });
    return UNTRACED;
  }

  const sink = built.find((b) => b.sink !== null)?.sink ?? null;
  const events = sink === null ? NO_EVENTS : foundryEvents(sink, policy);
  const backends = built.map((b) => b.backend);

  logger.info("Tracing on", {
    backends,
    sampleRatio: plan.sampleRatio,
    content: plan.content,
    serviceName: resource.serviceName,
  });

  return {
    tracer: otelTracer,
    observer: events.observer,
    contentFilter: contentFilterOf(plan.content),
    backends,
    shutdown: async () => {
      // Spans first: the tail-sampler's final flush may still complete runs.
      await step(logger, "trace flush and shutdown", () => tracing.shutdown());
      await events.drain(logger);
    },
  };
};
