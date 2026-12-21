// `observer/` — typed domain-event bus for the framework runtime. OTel
// pipeline setup and exporters live in `tracing/`.

export type { Observer } from "./observer.js";
export { NoopObserver, RecordingObserver, createObserver, createExhaustiveObserver } from "./observer.js";
export type { RunSummary, AggregateCounters } from "./buffered.js";
export { BufferedObserver, computeRunSummary } from "./buffered.js";
export { dispatchEvent } from "./dispatch.js";
export type { PersistencePolicy } from "./policy.js";
export {
  alwaysOn,
  errorOnly,
  ratio,
  hadRetry,
  anyOf,
  allOf,
  custom,
} from "./policy.js";
export { TailSamplingProcessor } from "./tail-sampling-processor.js";

// AI Foundry domain-event recording (FR-018/019/020). Pure mapping +
// vendor-neutral observers over a FoundryTelemetrySink port; the embedding
// application (the host) supplies the applicationinsights-backed sink.
export type { FoundryTelemetrySink } from "./ai-foundry-observer.js";
export { AiFoundryObserver, forwardEmission } from "./ai-foundry-observer.js";
export type { FoundryRunSummaryObserverOpts } from "./foundry-run-summary-observer.js";
export { FoundryRunSummaryObserver } from "./foundry-run-summary-observer.js";
export type { FoundryEmission, FiniteNumber, RunSummaryExtras } from "./foundry-event-mapping.js";
export {
  mapEventToFoundry,
  mapRunSummaryToFoundry,
  isCacheHit,
  FOUNDRY_EVENT_RUN_SUMMARY,
  FOUNDRY_EVENT_ROUTE_DECISION,
  FOUNDRY_EVENT_NODE_PRUNED,
  FOUNDRY_METRIC_RUN_LATENCY,
  FOUNDRY_METRIC_RUN_COST,
  FOUNDRY_METRIC_RUN_TOKENS,
  FOUNDRY_METRIC_NODE_LATENCY,
  FOUNDRY_METRIC_NODE_CACHE_HIT,
} from "./foundry-event-mapping.js";
