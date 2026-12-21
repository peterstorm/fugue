// foundry-event-mapping.ts — pure telemetry mapping core: framework
// `ObserverEvent`s → vendor-neutral `FoundryEmission`s (events + pre-aggregated
// metrics). No I/O or clock reads; dropped non-finite telemetry logs a warning
// so a monitoring false negative cannot disappear silently. `AiFoundryObserver`
// forwards each emission to a `FoundryTelemetrySink`.
//
// Spec anchors: FR-018 (run summaries, routing decisions, pruned branches),
// FR-019 (run-summary fields), FR-020 (metrics dimensioned by DAG/node identity).
//
// Two entry points, because `RunEndEvent` carries only duration and status:
//   * `mapEventToFoundry(event)` — exhaustive over every ObserverEvent; its
//     run-summary carries only what the bare event guarantees.
//   * `mapRunSummaryToFoundry(summary, runEnd)` — the full FR-019 emission from
//     an aggregated `RunSummary` (nodeCount, retryCount, cacheHitCount, cost).

import { match } from "ts-pattern";
import type { NodeSkippedEvent, ObserverEvent, RunEndEvent } from "../types/events.js";
import type { RunSummary } from "./buffered.js";
import { fwLogger } from "../logger.js";
import { safeDiagnosticRender } from "../types/safe-error.js";

export const FOUNDRY_EVENT_RUN_SUMMARY = "fugue.run.summary" as const;
export const FOUNDRY_EVENT_ROUTE_DECISION = "fugue.route.decision" as const;
export const FOUNDRY_EVENT_NODE_PRUNED = "fugue.node.pruned" as const;

export const FOUNDRY_METRIC_RUN_LATENCY = "fugue.run.latency_ms" as const;
export const FOUNDRY_METRIC_RUN_COST = "fugue.run.cost_usd" as const;
export const FOUNDRY_METRIC_RUN_TOKENS = "fugue.run.tokens" as const;
export const FOUNDRY_METRIC_NODE_LATENCY = "fugue.node.latency_ms" as const;
export const FOUNDRY_METRIC_NODE_CACHE_HIT = "fugue.node.cache_hit" as const;

type FoundryEventName =
  | typeof FOUNDRY_EVENT_RUN_SUMMARY
  | typeof FOUNDRY_EVENT_ROUTE_DECISION
  | typeof FOUNDRY_EVENT_NODE_PRUNED;

type FoundryMetricName =
  | typeof FOUNDRY_METRIC_RUN_LATENCY
  | typeof FOUNDRY_METRIC_RUN_COST
  | typeof FOUNDRY_METRIC_RUN_TOKENS
  | typeof FOUNDRY_METRIC_NODE_LATENCY
  | typeof FOUNDRY_METRIC_NODE_CACHE_HIT;

/** A number proven finite, so every emitted value is ingestible by Application Insights. */
export type FiniteNumber = number & { readonly __finite: unique symbol };

/** Smart constructor: the sole gateway to a {@link FiniteNumber}. */
const asFinite = (n: number): FiniteNumber | undefined =>
  Number.isFinite(n) ? (n as FiniteNumber) : undefined;

/**
 * Vendor-neutral telemetry emission, forwarded as `trackEvent` (customEvent
 * semantics) or `trackMetric` (a pre-aggregated sample; properties are dimensions).
 */
export type FoundryEmission =
  | {
      readonly kind: "event";
      readonly name: FoundryEventName;
      readonly properties: Record<string, string>;
      readonly measurements?: Record<string, FiniteNumber>;
    }
  | {
      readonly kind: "metric";
      readonly name: FoundryMetricName;
      readonly value: FiniteNumber;
      readonly properties?: Record<string, string>;
    };

/** Event emission; `measurements` is omitted (never present-and-empty) when nothing finite survived. */
const eventEmission = (
  name: FoundryEventName,
  properties: Record<string, string>,
  measurements?: Record<string, FiniteNumber>,
): Extract<FoundryEmission, { kind: "event" }> =>
  measurements
    ? { kind: "event", name, properties, measurements }
    : { kind: "event", name, properties };

/**
 * Zero or one `metric` emission: the single construction site, where finiteness
 * is enforced. The drop is deliberate (Application Insights rejects non-finite
 * values) but logged, so it cannot silently erase a metric.
 */
const metricEmission = (
  name: FoundryMetricName,
  value: number,
  properties?: Record<string, string>,
): readonly FoundryEmission[] => {
  const v = asFinite(value);
  if (v === undefined) {
    fwLogger().warn(
      `[foundry] dropping non-finite metric '${name}' (${safeDiagnosticRender(value)}) — Application Insights rejects non-finite values`,
    );
    return [];
  }
  return [properties !== undefined
    ? { kind: "metric", name, value: v, properties }
    : { kind: "metric", name, value: v }];
};

/** Only the finite entries, branded; `undefined` if none survive. Drops are logged as for metrics. */
const finiteMeasurements = (
  entries: Record<string, number>,
): Record<string, FiniteNumber> | undefined => {
  const out: Record<string, FiniteNumber> = {};
  let any = false;
  for (const [k, v] of Object.entries(entries)) {
    const finite = asFinite(v);
    if (finite !== undefined) {
      out[k] = finite;
      any = true;
    } else {
      fwLogger().warn(
        `[foundry] dropping non-finite measurement '${k}' (${safeDiagnosticRender(v)}) — Application Insights rejects non-finite values`,
      );
    }
  }
  return any ? out : undefined;
};

/**
 * Whether a `node-skipped` event counts as a cache hit (FR-020): a `checkpoint`
 * skip restored a persisted result; `already-completed` is a retry-pass artefact.
 * The single definition, shared by the cache-hit metric and run-summary counts.
 */
export const isCacheHit = (event: NodeSkippedEvent): boolean =>
  match(event.reason)
    .with("checkpoint", () => true)
    .with("already-completed", () => false)
    .exhaustive();

/**
 * A single `ObserverEvent` → zero or more emissions. A new variant must grow an
 * arm here, with a stated rationale when it maps to `[]`.
 */
export function mapEventToFoundry(
  event: ObserverEvent,
): readonly FoundryEmission[] {
  return match(event)
    .returnType<readonly FoundryEmission[]>()
    .with({ type: "run-end" }, (e) => runEndEmissions(e))
    .with({ type: "route-decided" }, (e) => {
      const props: Record<string, string> = {
        dagId: e.dagId,
        runId: e.runId,
        fromNodeId: e.fromNodeId,
        chosenTargets: e.chosenTargets.join(","),
        prunedTargets: e.prunedTargets.join(","),
        defaultTaken: String(e.defaultTaken),
      };
      const measurements = finiteMeasurements({
        chosenCount: e.chosenTargets.length,
        prunedCount: e.prunedTargets.length,
      });
      return [eventEmission(FOUNDRY_EVENT_ROUTE_DECISION, props, measurements)];
    })
    .with({ type: "node-pruned" }, (e) => [
      eventEmission(FOUNDRY_EVENT_NODE_PRUNED, {
        dagId: e.dagId,
        runId: e.runId,
        nodeId: e.nodeId,
        reason: e.reason,
      }),
    ])
    .with({ type: "node-end" }, (e) =>
      metricEmission(FOUNDRY_METRIC_NODE_LATENCY, e.duration, { dagId: e.dagId, nodeId: e.nodeId }))
    .with({ type: "node-skipped" }, (e) =>
      isCacheHit(e)
        ? metricEmission(FOUNDRY_METRIC_NODE_CACHE_HIT, 1, { dagId: e.dagId, nodeId: e.nodeId })
        : [])
    .with(
      { type: "run-start" },
      { type: "node-start" },
      { type: "sub-span" },
      { type: "witness-captured" },
      { type: "write-attempted" },
      { type: "freshness-violation" },
      { type: "human-intervention" },
      () => [],
    )
    // Node failures surface via OTel spans and the run summary's `status: "error"`.
    // Fan scheduling events (ADR-0090) are run-log budget diagnostics outside the
    // FR-004 trace and carry no FR-018/019/020 signal; a fan refusal surfaces like
    // a node error.
    .with(
      { type: "node-error" },
      { type: "fan-start" },
      { type: "fan-projection" },
      { type: "fan-refused" },
      { type: "behaviour-changed" },
      () => [],
    )
    .exhaustive();
}

/** Run-end from the bare event: only duration and status, plus the run-latency metric. */
function runEndEmissions(e: RunEndEvent): readonly FoundryEmission[] {
  return [
    eventEmission(
      FOUNDRY_EVENT_RUN_SUMMARY,
      { dagId: e.dagId, runId: e.runId, status: e.status },
      finiteMeasurements({ durationMs: e.duration }),
    ),
    ...metricEmission(FOUNDRY_METRIC_RUN_LATENCY, e.duration, { dagId: e.dagId }),
  ];
}

/** Aggregates with no home on `RunSummary`, supplied by the run-summary bridge. */
export interface RunSummaryExtras {
  /** Number of cache hits (checkpoint skips) for the run, if known. FR-019. */
  readonly cacheHitCount?: number;
  /** Total LLM token consumption for the run, if known. FR-020. */
  readonly totalTokens?: number;
}

/**
 * A fully-aggregated `RunSummary` → the complete FR-019 run-summary event plus
 * cost/token/run-latency metrics dimensioned by dagId (FR-020, SC-008).
 */
export function mapRunSummaryToFoundry(
  summary: RunSummary,
  runEnd: RunEndEvent,
  extras: RunSummaryExtras = {},
): readonly FoundryEmission[] {
  const measurements = finiteMeasurements({
    durationMs: summary.totalDuration,
    nodeCount: summary.nodeCount,
    retryCount: summary.retryCount,
    ...(extras.cacheHitCount !== undefined ? { cacheHitCount: extras.cacheHitCount } : {}),
    ...(summary.totalCostUsd !== undefined ? { totalCost: summary.totalCostUsd } : {}),
  });

  const properties: Record<string, string> = {
    dagId: runEnd.dagId,
    runId: summary.runId,
    status: summary.status,
  };

  // `metricEmission` gates finiteness; the `!== undefined` guards gate presence.
  const dagDim = { dagId: runEnd.dagId };
  return [
    eventEmission(FOUNDRY_EVENT_RUN_SUMMARY, properties, measurements),
    ...metricEmission(FOUNDRY_METRIC_RUN_LATENCY, summary.totalDuration, dagDim),
    ...(summary.totalCostUsd !== undefined
      ? metricEmission(FOUNDRY_METRIC_RUN_COST, summary.totalCostUsd, dagDim)
      : []),
    ...(extras.totalTokens !== undefined
      ? metricEmission(FOUNDRY_METRIC_RUN_TOKENS, extras.totalTokens, dagDim)
      : []),
  ];
}
