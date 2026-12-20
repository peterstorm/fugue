/**
 * MLflow-specific OTLP exporter — the only file that knows MLflow's attribute
 * schema. It derives MLflow attributes (mlflow.spanType, spanInputs/Outputs,
 * llm.cost, llm.model/provider, chat.tokenUsage, and filterable tags) from
 * vendor-neutral `ai.*` / `gen_ai.*` attributes and events at export time.
 *
 * Derived attributes are merged via a Proxy so the original span stays pristine
 * for other consumers. The otlp-transformer serializes object-valued attributes
 * as protobuf kvlist_value, which MLflow's server decodes.
 */
import type { ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter, TimedEvent } from "@opentelemetry/sdk-trace-base";
import {
  AI_SPAN_TYPE,
  AI_NODE_SIDE_EFFECTS_KIND,
  AI_HUMAN_ACTION,
  AI_HUMAN_ACTOR,
  AI_HUMAN_CONFIDENCE_BUCKET,
  AI_HUMAN_CONFIDENCE_SOURCE,
  AI_ROUTE_CONFIDENCE_BUCKET,
  AI_ROUTE_CONFIDENCE_SOURCE,
  AI_FRESHNESS_VIOLATION,
  AI_FRESHNESS_WITNESS_RESOURCE,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_SYSTEM,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_TOKENS,
  GEN_AI_USAGE_CACHE_READ_TOKENS,
  EVENT_NODE_INPUT,
  EVENT_NODE_OUTPUT,
  EVENT_GEN_AI_SYSTEM_MESSAGE,
  EVENT_GEN_AI_USER_MESSAGE,
  EVENT_GEN_AI_ASSISTANT_MESSAGE,
  EVENT_LLM_COST,
} from "./semantic-conventions.js";
import {
  createSpanAttributeRegistry,
  type SpanAttributeRegistry,
  type SpanAttributes,
} from "./span-attribute-registry.js";
import { fwLogger } from "../logger.js";

export interface MlflowOtlpExporterConfig {
  /** MLflow tracking server URL (e.g. "http://localhost:5000") */
  readonly url: string;
  /** Sent as the x-mlflow-experiment-id header. */
  readonly experimentId: string;
  /** Test seam: inner exporter factory; defaults to a lazy `@opentelemetry/exporter-trace-otlp-proto` import. */
  readonly createInner?: () => Promise<SpanExporter>;
  /**
   * Side-channel registry for object-valued span attributes. Defaults to a
   * private instance so parallel exporters never cross-corrupt; share one only
   * when an external producer writes attributes for spans this exporter exports.
   */
  readonly registry?: SpanAttributeRegistry;
}

/** Our span type values (lowercase, or MLflow constants passed by withLlmSpan / withToolSpan) to MLflow's. */
const SPAN_TYPE_TO_MLFLOW: Record<string, string> = {
  chain: "CHAIN",
  llm: "LLM",
  retriever: "RETRIEVER",
  tool: "TOOL",
  CHAT_MODEL: "CHAT_MODEL",
  TOOL: "TOOL",
  CHAIN: "CHAIN",
  LLM: "LLM",
  RETRIEVER: "RETRIEVER",
};

/** Accumulator threaded through event handlers as they walk a span's events. */
interface MlflowAccumulator {
  spanInputs: Record<string, unknown>;
  spanOutputs: Record<string, unknown>;
  llmCost: Record<string, number> | null;
}

interface EventHandlerCtx {
  readonly traceId: string;
  readonly parseFailureCounter: { count: number };
}

type EventHandler = (
  eventAttrs: Readonly<Record<string, unknown>>,
  acc: MlflowAccumulator,
  ctx: EventHandlerCtx,
) => void;

const mergeJsonDataField = (field: "spanInputs" | "spanOutputs"): EventHandler => (eventAttrs, acc, ctx) => {
  const data = eventAttrs["data"] as string | undefined;
  if (!data) {
    acc[field] = { ...acc[field], ...Object.fromEntries(Object.entries(eventAttrs)) };
    return;
  }
  try {
    acc[field] = { ...acc[field], ...JSON.parse(data) };
  } catch (e) {
    logParseFailure(ctx.parseFailureCounter, field, ctx.traceId, e);
    acc[field]["raw"] = data;
  }
};

/** Events whose payloads merge into MLflow's object-valued attributes. */
const EVENT_HANDLERS: ReadonlyMap<string, EventHandler> = new Map<string, EventHandler>([
  [EVENT_NODE_INPUT, mergeJsonDataField("spanInputs")],
  [EVENT_NODE_OUTPUT, mergeJsonDataField("spanOutputs")],
  [EVENT_GEN_AI_SYSTEM_MESSAGE, (eventAttrs, acc) => {
    const content = eventAttrs["content"] as string | undefined;
    const promptName = eventAttrs["ai.prompt_name"] as string | undefined;
    if (content) acc.spanInputs["system_prompt"] = content;
    if (promptName) acc.spanInputs["prompt_name"] = promptName;
  }],
  [EVENT_GEN_AI_USER_MESSAGE, (eventAttrs, acc) => {
    const content = eventAttrs["content"] as string | undefined;
    if (content) acc.spanInputs["user_prompt"] = content;
  }],
  [EVENT_GEN_AI_ASSISTANT_MESSAGE, (eventAttrs, acc) => {
    const reasoning = eventAttrs["reasoning_content"] as string | undefined;
    if (reasoning) acc.spanInputs["thinking"] = reasoning;
  }],
  [EVENT_LLM_COST, (eventAttrs, acc) => {
    acc.llmCost = {
      input_cost: Number(eventAttrs["input_cost"] ?? 0),
      output_cost: Number(eventAttrs["output_cost"] ?? 0),
      total_cost: Number(eventAttrs["total_cost"] ?? 0),
    };
  }],
]);

/** Rate-limited: logs the first failure, then at every order-of-magnitude milestone (10, 100, …). */
const logParseFailure = (counter: { count: number }, field: string, traceId: string, err: unknown): void => {
  counter.count++;
  const c = counter.count;
  const shouldLog = c === 1 || (c >= 10 && c % Math.pow(10, Math.floor(Math.log10(c))) === 0);
  if (shouldLog) {
    fwLogger().warn(
      `[MlflowOtlpExporter] JSON parse failed for ${field} on trace ${traceId} (occurrence ${c}): ${err instanceof Error ? err.message : err}`,
    );
  }
};

/** Wrap a span so that `attributes` reads merge an extra object on top. */
const withMergedAttrs = (span: ReadableSpan, extra: SpanAttributes): ReadableSpan =>
  new Proxy(span, {
    get(target, prop, receiver) {
      if (prop === "attributes") {
        return { ...(target.attributes as Record<string, unknown>), ...extra };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

type RawSpanAttrs = Readonly<Record<string, unknown>>;
type DerivedAttrs = Record<string, unknown>;

// Unknown values default to CHAIN, logged so the coercion cannot mask a producer typo.
const spanTypeAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const spanType = attrs[AI_SPAN_TYPE] as string | undefined;
  if (!spanType) return {};
  const mlflowType = SPAN_TYPE_TO_MLFLOW[spanType];
  if (!mlflowType) {
    fwLogger().warn(
      `[MlflowOtlpExporter] Unknown spanType="${spanType}" → defaulting to CHAIN`,
    );
  }
  return { "mlflow.spanType": mlflowType ?? "CHAIN" };
};

const eventDerivedAttrs = (events: readonly TimedEvent[] | undefined, ctx: EventHandlerCtx): DerivedAttrs => {
  const acc: MlflowAccumulator = { spanInputs: {}, spanOutputs: {}, llmCost: null };
  for (const event of events ?? []) {
    EVENT_HANDLERS.get(event.name)?.(event.attributes ?? {}, acc, ctx);
  }
  const out: DerivedAttrs = {};
  if (Object.keys(acc.spanInputs).length > 0) out["mlflow.spanInputs"] = acc.spanInputs;
  if (Object.keys(acc.spanOutputs).length > 0) out["mlflow.spanOutputs"] = acc.spanOutputs;
  if (acc.llmCost) out["mlflow.llm.cost"] = acc.llmCost;
  return out;
};

const tokenUsageAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const tokensIn = attrs[GEN_AI_USAGE_INPUT_TOKENS] as number | undefined;
  const tokensOut = attrs[GEN_AI_USAGE_OUTPUT_TOKENS] as number | undefined;
  // Absent cache figures default to 0: enrichment writes them unconditionally,
  // so a pre-caching span and a cache-inert span produce identical tokenUsage.
  const cacheWriteTokens = attrs[GEN_AI_USAGE_CACHE_WRITE_TOKENS] as number | undefined;
  const cacheReadTokens = attrs[GEN_AI_USAGE_CACHE_READ_TOKENS] as number | undefined;
  if (tokensIn === undefined && tokensOut === undefined) return {};
  return {
    "mlflow.chat.tokenUsage": {
      input_tokens: tokensIn ?? 0,
      output_tokens: tokensOut ?? 0,
      cache_write_tokens: cacheWriteTokens ?? 0,
      cache_read_tokens: cacheReadTokens ?? 0,
      total_tokens: (tokensIn ?? 0) + (tokensOut ?? 0),
    },
  };
};

// Model and provider only when a model is present, so non-LLM spans get no provider stamp.
const modelAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const model = attrs[GEN_AI_REQUEST_MODEL];
  return model !== undefined
    ? { "mlflow.llm.model": model, "mlflow.llm.provider": attrs[GEN_AI_SYSTEM] ?? "unknown" }
    : {};
};

// Only writes/external-call nodes are tagged, so pure-transform spans get no misleading tag.
const sideEffectAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const seKind = attrs[AI_NODE_SIDE_EFFECTS_KIND] as string | undefined;
  return seKind === "writes" || seKind === "external-call" ? { "mlflow.side_effects": seKind } : {};
};

const routeConfidenceAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const out: DerivedAttrs = {};
  const bucket = attrs[AI_ROUTE_CONFIDENCE_BUCKET] as string | undefined;
  if (bucket) out["mlflow.route.confidence_bucket"] = bucket;
  const source = attrs[AI_ROUTE_CONFIDENCE_SOURCE] as string | undefined;
  if (source) out["mlflow.route.confidence_source"] = source;
  return out;
};

const freshnessAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const out: DerivedAttrs = {};
  const violation = attrs[AI_FRESHNESS_VIOLATION] as string | boolean | undefined;
  if (violation) out["mlflow.freshness.violation"] = true;
  const resource = attrs[AI_FRESHNESS_WITNESS_RESOURCE] as string | undefined;
  if (resource) out["mlflow.freshness.resource"] = resource;
  return out;
};

const humanInterventionAttrs = (attrs: RawSpanAttrs): DerivedAttrs => {
  const action = attrs[AI_HUMAN_ACTION] as string | undefined;
  if (!action) return {};
  const out: DerivedAttrs = { "mlflow.human.action": action };
  const actor = attrs[AI_HUMAN_ACTOR] as string | undefined;
  if (actor) out["mlflow.human.actor"] = actor;
  const confBucket = attrs[AI_HUMAN_CONFIDENCE_BUCKET] as string | undefined;
  if (confBucket) out["mlflow.human.confidence_bucket_at_intervention"] = confBucket;
  const confSource = attrs[AI_HUMAN_CONFIDENCE_SOURCE] as string | undefined;
  if (confSource) out["mlflow.human.confidence_source_at_intervention"] = confSource;
  return out;
};

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class MlflowOtlpExporter implements SpanExporter {
  private innerPromise: Promise<SpanExporter> | null = null;
  private failedPermanently: Error | null = null;
  private readonly config: MlflowOtlpExporterConfig;
  private readonly parseFailureCounter = { count: 0 };
  private readonly registry: SpanAttributeRegistry;

  /** Health check: non-null when initialization failed permanently. */
  get failed(): Error | null {
    return this.failedPermanently;
  }

  /** True when the exporter has permanently failed and all future spans will be dropped. */
  get isDegraded(): boolean {
    return this.failedPermanently !== null;
  }

  /** Cumulative per-instance JSON parse failures on spanInputs / spanOutputs data fields. */
  get parseFailureCount(): number {
    return this.parseFailureCounter.count;
  }

  /** Number of spans dropped (permanent init failure or inner export failure). */
  droppedSpanCount = 0;

  private initAttempts = 0;
  private static readonly MAX_INIT_ATTEMPTS = 3;

  constructor(config: MlflowOtlpExporterConfig) {
    this.config = config;
    this.registry = config.registry ?? createSpanAttributeRegistry();
  }

  /** The side-channel registry this exporter owns or was wired with. */
  getRegistry(): SpanAttributeRegistry {
    return this.registry;
  }

  /**
   * Lazy-init the inner exporter, latching permanent failure only after
   * MAX_INIT_ATTEMPTS so a startup network blip cannot kill telemetry for a
   * long-lived process.
   */
  private getInner(): Promise<SpanExporter | null> {
    if (this.failedPermanently) return Promise.resolve(null);
    if (!this.innerPromise) {
      const factory =
        this.config.createInner ??
        (async () => {
          const mod = await import("@opentelemetry/exporter-trace-otlp-proto");
          return new mod.OTLPTraceExporter({
            url: `${this.config.url}/v1/traces`,
            headers: {
              "x-mlflow-experiment-id": this.config.experimentId,
            },
          });
        });
      this.innerPromise = factory().catch((err) => {
        this.initAttempts++;
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.initAttempts >= MlflowOtlpExporter.MAX_INIT_ATTEMPTS) {
          this.failedPermanently = error;
          fwLogger().error(
            `[MlflowOtlpExporter] Permanent initialization failure after ${this.initAttempts} attempts — all future spans will be dropped:`,
            this.failedPermanently,
          );
        } else {
          fwLogger().warn(
            `[MlflowOtlpExporter] Init attempt ${this.initAttempts}/${MlflowOtlpExporter.MAX_INIT_ATTEMPTS} failed, will retry on next export:`,
            error.message,
          );
          this.innerPromise = null;
        }
        throw error;
      });
    }
    // Surface a failure as `null`, never re-triggering the import.
    return this.innerPromise.catch(() => null);
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    // Wrap inline, with no intermediate registry storage, so an exception cannot leak entries.
    const wrapped = spans.map((span) => {
      const extra = this.computeDerivedAttrs(span);
      const registryExtra = this.registry.pop(span.spanContext().spanId);
      const merged = registryExtra ? { ...registryExtra, ...extra } : extra;
      return merged && Object.keys(merged).length > 0 ? withMergedAttrs(span, merged) : span;
    });

    this.getInner()
      .then((inner) => {
        if (!inner) {
          // Permanent failure: surface to the SDK so it stops retrying.
          this.droppedSpanCount += spans.length;
          resultCallback({ code: 1, error: this.failedPermanently ?? undefined });
          return;
        }
        inner.export(wrapped, (result) => {
          if (result.code !== 0) {
            this.droppedSpanCount += spans.length;
            fwLogger().warn(
              `[MlflowOtlpExporter] Inner exporter failed for ${spans.length} span(s):`,
              result.error?.message ?? "unknown error",
            );
          }
          resultCallback(result);
        });
      })
      .catch((err) => {
        fwLogger().error("[MlflowOtlpExporter] Failed to initialize OTLP exporter:", err);
        this.droppedSpanCount += spans.length;
        resultCallback({ code: 1, error: err instanceof Error ? err : new Error(String(err)) });
      });
  }

  private computeDerivedAttrs(span: ReadableSpan): SpanAttributes | undefined {
    const attrs = span.attributes as RawSpanAttrs;
    const events = (span as { events?: TimedEvent[] }).events;
    const ctx: EventHandlerCtx = {
      traceId: span.spanContext().traceId,
      parseFailureCounter: this.parseFailureCounter,
    };

    const out: DerivedAttrs = {
      ...spanTypeAttrs(attrs),
      ...eventDerivedAttrs(events, ctx),
      ...tokenUsageAttrs(attrs),
      ...modelAttrs(attrs),
      ...sideEffectAttrs(attrs),
      ...routeConfidenceAttrs(attrs),
      ...freshnessAttrs(attrs),
      ...humanInterventionAttrs(attrs),
    };

    return Object.keys(out).length > 0 ? out : undefined;
  }

  /**
   * The initialized inner exporter for a lifecycle call, or null. Never throws:
   * throwing would abort the OTel SDK shutdown chain and leave sibling exporters
   * un-closed; `failed` and `droppedSpanCount` are the health-check surface.
   */
  private async innerFor(operation: "shutdown" | "forceFlush"): Promise<SpanExporter | null> {
    if (this.failedPermanently) {
      fwLogger().warn(
        `[MlflowOtlpExporter] ${operation}() called but exporter failed permanently ` +
        `(${this.droppedSpanCount} spans dropped): ${this.failedPermanently.message}`,
      );
      return null;
    }
    if (!this.innerPromise) return null;
    return this.innerPromise.catch((e) => {
      fwLogger().warn(
        `[MlflowOtlpExporter] inner exporter unavailable during ${operation}(): ${errorMessage(e)}`,
      );
      return null;
    });
  }

  async shutdown(): Promise<void> {
    const inner = await this.innerFor("shutdown");
    if (inner?.shutdown) await inner.shutdown();
  }

  async forceFlush(): Promise<void> {
    const inner = await this.innerFor("forceFlush");
    const flush = (inner as { forceFlush?: () => Promise<void> } | null)?.forceFlush;
    if (flush) await flush.call(inner);
  }
}

/** Factory function for creating an MLflow exporter. */
export const createMlflowExporter = (config: MlflowOtlpExporterConfig): MlflowOtlpExporter =>
  new MlflowOtlpExporter(config);
