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

import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import {
  BufferedObserver,
  FoundryRunSummaryObserver,
  IDENTITY_FILTER,
  anyOf,
  createAzureMonitorExporter,
  createMlflowExporter,
  errorOnly,
  hadRetry,
  initTracing,
  noopObserver,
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
import { createAppInsightsSink, type AppInsightsConnection } from "./app-insights-sink.js";

type MlflowTarget = Extract<TraceTarget, { kind: "mlflow" }>;

/**
 * The messages that say tracing came on and that a drain step failed. The
 * observability smoke (`examples/observability-smoke/run.sh`) reads both from
 * the host's log, so they are a contract, pinned by this module's tests.
 */
export const TRACING_ON_MESSAGE = "Tracing on";
export const SHUTDOWN_STEP_FAILED_PREFIX = "Observability shutdown:";

/** What the host wires into every run, and how to drain it. */
export type ObservabilityRuntime = Readonly<{
  tracer: Tracer;
  observer: Observer;
  contentFilter: ContentFilter | null;
  /** The backends actually exporting — fewer than planned when one could not be built; `[]` when untraced. */
  backends: readonly TraceBackend[];
  /**
   * Flush and stop spans, then domain events. Never rejects; each failure is
   * logged. Runs once: a second call (an entrypoint's error path after its
   * shutdown hook already drained) awaits the first.
   */
  shutdown: () => Promise<void>;
}>;

/** The effectful constructors, replaceable so tests need no live MLflow, Azure or global OTel. */
export type ObservabilitySeams = Readonly<{
  initTracing: typeof initTracing;
  mlflowExporter: (target: MlflowTarget) => SpanExporter;
  /** The Entra credential of one Foundry target, shared by its exporter and its sink. */
  credential: () => TokenCredential;
  foundryExporter: (connection: AppInsightsConnection) => SpanExporter;
  foundrySink: (connection: AppInsightsConnection, resource: TracingResource) => FoundryTelemetrySink;
}>;

const defaultSeams: ObservabilitySeams = {
  initTracing,
  mlflowExporter: (target) => createMlflowExporter({ url: target.trackingUri, experimentId: target.experimentId }),
  credential: () => new DefaultAzureCredential(),
  foundryExporter: (connection) =>
    createAzureMonitorExporter({
      auth:
        connection.auth === "entra-id"
          ? { connectionString: connection.connectionString, credential: connection.credential }
          : { connectionString: connection.connectionString },
    }),
  foundrySink: (connection, resource) => createAppInsightsSink(connection, resource),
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
  observer: noopObserver,
  contentFilter: null,
  backends: [],
  shutdown: async () => {},
};

/** One target's built parts: MLflow is an exporter; Foundry is an exporter and its event sink, together. */
type BuiltTarget =
  | Readonly<{ backend: "mlflow"; exporter: SpanExporter }>
  | Readonly<{ backend: "foundry"; exporter: SpanExporter; sink: FoundryTelemetrySink }>;

const buildTarget = (
  target: TraceTarget,
  resource: TracingResource,
  seams: ObservabilitySeams,
  logger: LogPort,
): BuiltTarget | null => {
  try {
    return match(target)
      .with({ kind: "mlflow" }, (t): BuiltTarget => ({ backend: "mlflow", exporter: seams.mlflowExporter(t) }))
      .with({ kind: "foundry" }, (t): BuiltTarget => {
        // Exporter and sink together or neither: a Foundry leg without its
        // events (or events without spans) would be half a backend. One
        // credential serves both, so the leg holds one Entra token cache.
        const connection: AppInsightsConnection =
          t.auth === "entra-id"
            ? { auth: "entra-id", connectionString: t.connectionString, credential: seams.credential() }
            : { auth: "connection-string", connectionString: t.connectionString };
        const exporter = seams.foundryExporter(connection);
        return { backend: "foundry", exporter, sink: seams.foundrySink(connection, resource) };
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
    logger.warn(`${SHUTDOWN_STEP_FAILED_PREFIX} ${what} failed`, { error: safeErrorMessage(error) });
  }
};

/** The domain-event layer: the observer every run reports to, and how to drain it. */
type EventLayer = Readonly<{ observer: Observer; drain: (logger: LogPort) => Promise<void> }>;

const NO_EVENTS: EventLayer = { observer: noopObserver, drain: async () => {} };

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
      // Each close and the flush is its own step: a throwing close must not
      // leave the other observer's sweep timer running, nor skip the flush.
      await step(logger, "buffered observer close", () => buffered.close());
      await step(logger, "run-summary observer close", () => summaries.close());
      await step(logger, "Application Insights flush", () => sink.flush());
    },
  };
};

const warnIgnored = (plan: ObservabilityPlan, logger: LogPort): void => {
  if (plan.ignored.length > 0) {
    logger.warn("Observability settings ignored: set, but without effect", { ignored: plan.ignored });
  }
};

/** `effect` run at most once; every call after the first awaits the first. */
const once = (effect: () => Promise<void>): (() => Promise<void>) => {
  let running: Promise<void> | undefined;
  return () => (running ??= effect());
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

  const foundry = built.find((b) => b.backend === "foundry");
  const events = foundry === undefined ? NO_EVENTS : foundryEvents(foundry.sink, policy);
  const backends = built.map((b) => b.backend);

  logger.info(TRACING_ON_MESSAGE, {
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
    shutdown: once(async () => {
      // Spans first: the tail-sampler's final flush may still complete runs.
      await step(logger, "trace flush and shutdown", () => tracing.shutdown());
      await events.drain(logger);
    }),
  };
};
