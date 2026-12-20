/**
 * Tail-sampling span processor: buffers spans per trace and, when the root span
 * ends, lets the PersistencePolicy export or discard the whole trace. A
 * SpanProcessor, so it needs no separate BatchSpanProcessor.
 */
import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { PersistencePolicy } from "./policy.js";
import { retriesAmong, type RunSummary } from "./run-summary.js";
import { AI_LLM_COST_USD, AI_RUN_ID, nodeIdOfSpanName } from "../tracing/semantic-conventions.js";
import { logFrameworkWithoutThrowing } from "../logger.js";

/** Maximum age (ms) for a trace buffer before it's evicted as orphaned. */
const BUFFER_TTL_MS = 5 * 60 * 1000; // 5 minutes
/** Minimum interval between TTL/size eviction sweeps (kept off the onEnd hot path). */
const EVICTION_SWEEP_INTERVAL_MS = 30_000;
/** Maximum number of buffered traces before forced eviction of oldest. */
const MAX_BUFFERED_TRACES = 1000;

interface TraceBuffer {
  spans: ReadableSpan[];
  createdAt: number;
}

const exportAsync = (
  exporter: SpanExporter,
  spans: ReadableSpan[],
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    exporter.export(spans, (result) => {
      if (result.code === 0) resolve();
      else reject(result.error ?? new Error("export failed"));
    });
  });

export class TailSamplingProcessor implements SpanProcessor {
  private readonly exporter: SpanExporter;
  private readonly policy: PersistencePolicy;
  private readonly buffers = new Map<string, TraceBuffer>();
  /** Track in-flight exports so forceFlush/shutdown can await them. */
  private readonly pendingExports = new Set<Promise<void>>();
  private lastEvictedAt = 0;

  exported = 0;
  dropped = 0;
  evicted = 0;
  /** Exports whose transport rejected; operators alert on this. */
  exportFailed = 0;

  private readonly now: () => number;

  constructor(
    exporter: SpanExporter,
    policy: PersistencePolicy,
    opts?: { readonly now?: () => number },
  ) {
    this.exporter = exporter;
    this.policy = policy;
    this.now = opts?.now ?? Date.now;
  }

  onStart(_span: Span, _parentContext: Context): void {
    // Spans are buffered on end.
  }

  onEnd(span: ReadableSpan): void {
    const traceId = span.spanContext().traceId;
    let buffer = this.buffers.get(traceId);
    if (!buffer) {
      buffer = { spans: [], createdAt: this.now() };
      this.buffers.set(traceId, buffer);
    }
    buffer.spans.push(span);

    // If this is a root span (no parent), the trace is complete — decide now.
    if (!span.parentSpanContext?.spanId) {
      this.buffers.delete(traceId);
      this.processCompleteTrace(span, buffer);
    }

    // Throttled periodic eviction of orphaned buffers — keep onEnd O(1).
    const now = this.now();
    if (now - this.lastEvictedAt > EVICTION_SWEEP_INTERVAL_MS) {
      this.lastEvictedAt = now;
      this.evictStaleBuffers();
    }
  }

  private evictStaleBuffers(): void {
    const now = this.now();
    for (const [traceId, buffer] of this.buffers) {
      if (now - buffer.createdAt > BUFFER_TTL_MS) {
        logFrameworkWithoutThrowing("warn", `[TailSamplingProcessor] Evicting orphaned trace buffer ${traceId} (age: ${now - buffer.createdAt}ms, spans: ${buffer.spans.length})`);
        this.buffers.delete(traceId);
        this.evicted++;
      }
    }

    // Size-based eviction (oldest first) if over max
    if (this.buffers.size > MAX_BUFFERED_TRACES) {
      const entries = [...this.buffers.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
      const toEvict = entries.slice(0, this.buffers.size - MAX_BUFFERED_TRACES);
      for (const [traceId] of toEvict) {
        logFrameworkWithoutThrowing("warn", `[TailSamplingProcessor] Evicting trace buffer ${traceId} (max size exceeded)`);
        this.buffers.delete(traceId);
        this.evicted++;
      }
    }
  }

  private trackExport(spans: ReadableSpan[], traceId: string): void {
    // Store the chained promise, not the raw one, so a rejection is handled
    // immediately and counted exactly once.
    const logged = exportAsync(this.exporter, spans).catch((err) => {
      this.exportFailed++;
      logFrameworkWithoutThrowing("error", `[TailSamplingProcessor] Export failed for trace ${traceId}:`, err);
    });
    this.pendingExports.add(logged);
    logged.finally(() => this.pendingExports.delete(logged));
  }

  private processCompleteTrace(rootSpan: ReadableSpan, buffer: TraceBuffer): void {
    const summary = this.extractRunSummary(rootSpan, buffer);
    const shouldFlush = this.policy.shouldFlush(summary);

    if (shouldFlush) {
      this.exported++;
      this.trackExport(buffer.spans, rootSpan.spanContext().traceId);
    } else {
      this.dropped++;
    }
  }

  private extractRunSummary(rootSpan: ReadableSpan, buffer: TraceBuffer): RunSummary {
    const traceId = rootSpan.spanContext().traceId;
    const isError = rootSpan.status.code === 2; // OTel ERROR

    // A repeated `node:<id>` span is a retry, counted as the event side counts
    // repeated node-starts; other repeated names (several LLM calls) are not.
    const attempts: string[] = [];
    let totalCostUsd = 0;
    for (const span of buffer.spans) {
      const nodeId = nodeIdOfSpanName(span.name);
      if (nodeId !== null) attempts.push(nodeId);
      const cost = span.attributes[AI_LLM_COST_USD];
      if (typeof cost === "number") {
        totalCostUsd += cost;
      }
    }

    const startMs = rootSpan.startTime[0] * 1000 + rootSpan.startTime[1] / 1e6;
    const endMs = rootSpan.endTime[0] * 1000 + rootSpan.endTime[1] / 1e6;

    // The trace id stands in only when the producer did not tag a run id.
    const runIdAttr = rootSpan.attributes[AI_RUN_ID];
    const runId = typeof runIdAttr === "string" && runIdAttr.length > 0
      ? runIdAttr
      : `tr-${traceId}`;

    return {
      runId,
      status: isError ? "error" : "ok",
      totalDuration: endMs - startMs,
      nodeCount: new Set(attempts).size,
      retryCount: retriesAmong(attempts),
      totalCostUsd,
      freshnessViolationCount: 0,
      humanInterventionCount: 0,
      routeDecisionCount: 0,
    };
  }

  async forceFlush(): Promise<void> {
    // Incomplete traces are exported regardless of policy on flush/shutdown.
    for (const [traceId, buffer] of this.buffers) {
      if (buffer.spans.length > 0) {
        this.trackExport(buffer.spans, traceId);
      }
    }
    this.buffers.clear();
    await Promise.allSettled([...this.pendingExports]);
    // A rejection escaping into the SDK shutdown path makes a clean stop look like a crash.
    if (this.exporter.forceFlush) {
      try {
        await this.exporter.forceFlush();
      } catch (err) {
        this.exportFailed++;
        logFrameworkWithoutThrowing("error", "[TailSamplingProcessor] exporter.forceFlush rejected during flush:", err);
      }
    }
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
    await this.exporter.shutdown?.();
  }
}
