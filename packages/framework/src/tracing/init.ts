/**
 * Initialize the OTel tracing pipeline with tail-based sampling. Vendor-neutral:
 * accepts any SpanExporter, or a non-empty list of them for simultaneous
 * multi-backend export (FR-002) via {@link CompositeSpanExporter}.
 */
import type { SpanExporter } from "@opentelemetry/sdk-trace-base";
import { context, propagation, trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { resourceFromAttributes, type Resource } from "@opentelemetry/resources";
import { TailSamplingProcessor } from "../observer/tail-sampling-processor.js";
import type { PersistencePolicy } from "../observer/policy.js";
import { CompositeSpanExporter, type ChildFailureCount } from "./composite-exporter.js";
import { withContentGate } from "./content-gate.js";
import { resolveContentFilter, type ContentFilter } from "./content-filter.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

/**
 * Who emits the spans: the OTel resource every exported span carries. Backends
 * group by it — Application Insights shows `service.name` as the role name in
 * Foundry and the application map, MLflow keeps it on each trace — so separate
 * processes (a host, each tenant worker) stay distinguishable.
 */
export interface TracingResource {
  /** `service.name`. Non-empty: an anonymous service is the OTel default. */
  readonly serviceName: NonEmptyString;
  /** Further resource attributes, e.g. `service.instance.id` or a tenant. Never `service.name`: that is {@link serviceName}. */
  readonly attributes?: Readonly<Record<string, string>> & { readonly "service.name"?: never };
}

/** The resource attributes `resource` stands for; `service.name` cannot be overridden by `attributes`. */
export const tracingResourceAttributes = (resource: TracingResource): Readonly<Record<string, string>> => ({
  ...resource.attributes,
  "service.name": resource.serviceName,
});

/**
 * `resource` as an OpenTelemetry `Resource`, for any other OTel pipeline in the
 * process that should name the same service — e.g. the Application Insights
 * client a host's domain-event sink uses — so spans, events and metrics agree.
 */
export const otelResourceOf = (resource: TracingResource): Resource =>
  resourceFromAttributes(tracingResourceAttributes(resource));

export interface TracingConfig {
  /**
   * One span exporter, or a non-empty list delivering the same spans to every
   * backend (FR-002). Normalized by {@link normalizeExporter}.
   */
  readonly exporter: SpanExporter | readonly [SpanExporter, ...SpanExporter[]];
  /** Persistence policy for tail-based sampling */
  readonly policy: PersistencePolicy;
  /**
   * What text the exporters may see (ADR-0136): `null` withholds prompts,
   * outputs, tool input and results, and error messages; a filter
   * (`piiScrubber`, `IDENTITY_FILTER`) lets its result through. Required, so
   * that exporting content is a decision. Build the runs' `NodeContext` with
   * {@link TracingHandle.contentFilter}: its filter covers prompts and node data
   * only, so a stricter one there does not hold back tool calls or errors.
   */
  readonly contentFilter: ContentFilter | null;
  /**
   * The resource the spans carry. Absent → the OTel SDK's detected default
   * (`unknown_service:<runtime>` unless `OTEL_SERVICE_NAME` is set).
   */
  readonly resource?: TracingResource;
}

const isExporterList = (
  exporter: SpanExporter | readonly SpanExporter[],
): exporter is readonly SpanExporter[] => Array.isArray(exporter);

/**
 * Collapse the exporter config into one `SpanExporter`: a single exporter or a
 * one-element list is used bare (SC-006: one backend gets no Composite
 * wrapper), two or more are wrapped, and an empty list is rejected.
 */
export const normalizeExporter = (
  exporter: SpanExporter | readonly SpanExporter[],
): SpanExporter => {
  if (!isExporterList(exporter)) return exporter;
  // The public type forbids `[]`, but dynamically-built lists cross an untyped boundary.
  if (exporter.length === 0) {
    throw new Error(
      "TracingConfig.exporter: empty exporter list — provide at least one SpanExporter",
    );
  }
  if (exporter.length === 1) return exporter[0]!;
  // Sound: length >= 2 here. The single sanctioned re-narrowing to the non-empty tuple.
  return new CompositeSpanExporter(
    exporter as readonly [SpanExporter, ...SpanExporter[]],
  );
};

export interface TracingHandle {
  /** The tail-sampling processor (for monitoring exported/dropped counts). */
  readonly processor: TailSamplingProcessor;
  /**
   * The policy bound to the tail-sampler. Pass this same instance to a
   * `BufferedObserver` so events and spans make one persistence decision per run.
   */
  readonly policy: PersistencePolicy;
  /** The filter the exporters are behind, for the runs' `NodeContext`. */
  readonly contentFilter: ContentFilter | null;
  readonly flush: () => Promise<void>;
  /**
   * Shut down the tracing pipeline and release its process-global OTel
   * registrations, so a later `initTracing` in this process takes effect.
   */
  readonly shutdown: () => Promise<void>;
  /**
   * Per-child export-failure counts when two or more backends fan out, else
   * `null`. Informational only: a failing secondary backend must never gate
   * readiness (FR-026), so surface it as a degraded signal.
   */
  readonly exporterFailures: () => ReadonlyArray<ChildFailureCount> | null;
}

/**
 * Release the process-global registrations `NodeSDK.start()` made (tracer
 * provider, context manager, propagator). `NodeSDK.shutdown()` stops the
 * pipeline but leaves them registered, and the OTel API refuses a second
 * registration, so without this a later `initTracing` in the same process
 * would leave every span going to the shut-down provider — silently lost.
 */
const releaseGlobals = (): void => {
  trace.disable();
  context.disable();
  propagation.disable();
};

/**
 * The pipeline that holds the process-global registrations. Only the handle
 * that is still the active one releases them on shutdown, so shutting down an
 * old handle again (or after a newer pipeline started) cannot disable the live
 * pipeline's provider and lose its spans.
 */
let activePipeline: symbol | null = null;

export async function initTracing(config: TracingConfig): Promise<TracingHandle> {
  const exporter = normalizeExporter(config.exporter);
  const composite = exporter instanceof CompositeSpanExporter ? exporter : null;
  const contentFilter = resolveContentFilter(config);
  const tailProcessor = new TailSamplingProcessor(withContentGate(exporter, contentFilter), config.policy);

  const sdk = new NodeSDK({
    spanProcessors: [tailProcessor],
    ...(config.resource !== undefined
      ? { resource: otelResourceOf(config.resource) }
      : {}),
  });
  sdk.start();
  const pipeline = Symbol("tracing-pipeline");
  activePipeline = pipeline;
  let stopped: Promise<void> | undefined;

  return {
    processor: tailProcessor,
    policy: config.policy,
    contentFilter,
    flush: async () => tailProcessor.forceFlush(),
    // Runs once; a repeat awaits the first. Globals are released even when the
    // SDK's shutdown rejects — a leftover registration would capture the next
    // initTracing's spans — but only while this handle is still the active one.
    shutdown: () =>
      (stopped ??= (async () => {
        try {
          await sdk.shutdown();
        } finally {
          if (activePipeline === pipeline) {
            releaseGlobals();
            activePipeline = null;
          }
        }
      })()),
    exporterFailures: () => (composite ? composite.childFailureCounts : null),
  };
}
