# Observability Backends

Fugue emits two observability signals: execution **traces** (OpenTelemetry spans) and DAG **domain events and metrics** (`Observer` events). The framework ships the building blocks for sending both to MLflow, to Azure AI Foundry, or to both at once. Choosing the backends and wiring them together is the embedding application's job.

This document covers what those building blocks are, how Foundry authentication works, and how fan-out and fault isolation behave. For the trace pipeline internals see [tracing-pipeline.md](./tracing-pipeline.md).

> **The host does not wire any of this yet.** `@fuguejs/host` builds its shared infrastructure with `noopTracer` and no observer, and its `MLFLOW_TRACKING_URI` / `MLFLOW_EXPERIMENT_ID` settings are parsed but not read. A DAG run on the host therefore exports no traces and no domain events. Until the host composes the pieces below, only an application that calls `runDag` itself can use them.

---

## The building blocks

| Signal | Framework export | Backend |
|---|---|---|
| Traces | `createMlflowExporter({ url, experimentId })` | MLflow's OTLP endpoint (`{url}/v1/traces`) |
| Traces | `createAzureMonitorExporter({ auth })` | An Application Insights resource, which Foundry's Tracing tab reads |
| Traces | `initTracing({ exporter, policy })` | Starts the OTel SDK with tail-based sampling; `exporter` is one exporter or a non-empty list of them |
| Domain events + metrics | `AiFoundryObserver` over a `FoundryTelemetrySink` | Application Insights `customEvents` / `customMetrics` |
| Domain events + metrics | `BufferedObserver(inner, policy)` | Gates the inner observer by the same persistence decision as the spans |

`FoundryTelemetrySink` is a port (`trackEvent`, `trackMetric`, `flush`). The framework never imports `applicationinsights` (ADR-0047, ADR-0048); the application supplies the adapter, typically an isolated `TelemetryClient` from the `applicationinsights` package (`new TelemetryClient(connectionString, { useGlobalProviders: false })`, so it does not compete with `initTracing` for the process-global OTel provider).

### Composing them

1. Build the exporter list: an MLflow exporter, an Azure Monitor exporter, or both.
2. Build one `PersistencePolicy`, for example `anyOf(errorOnly(), hadRetry(), ratio(0.1))`.
3. Call `initTracing({ exporter: [...], policy })`.
4. If Foundry is a backend, build the sink, wrap `new AiFoundryObserver(sink)` in `new BufferedObserver(inner, policy)` with **the same policy instance**, and hand that observer to the run. Otherwise use `NoopObserver`.
5. On shutdown, `flush()` the tracing handle and the sink.

Sharing the policy instance is what keeps the two signals coherent: a trace the tail-sampler discards produces no domain events either (FR-021, SC-010).

---

## Authentication (Foundry traces)

Foundry's Tracing tab reads from an **Application Insights** resource, so the trace exporter authenticates to Application Insights. `AzureMonitorAuth` is a union with two valid shapes:

| Mode | `auth` | Auth governed by |
|---|---|---|
| Connection string | `{ connectionString }` | the connection string itself |
| Entra ID | `{ connectionString, credential }` | the `TokenCredential` (e.g. `DefaultAzureCredential`) |

**Supply the connection string in both modes.** The Azure Monitor SDK reads the ingestion endpoint from it; Entra ID governs *authentication*, not *endpoint discovery*. Under Entra ID the identity needs the **Monitoring Metrics Publisher** role on the Application Insights resource.

The empty-auth state (`{}`) and a blank connection string are compile errors: the union requires at least one field and `connectionString` is a `NonEmptyString`. The runtime guard exists only for config built from untyped input.

The connection string is on the Application Insights resource's **Overview** page. Foundry's Tracing tab shows which resource a project is connected to.

---

## Fan-out / Dual-Export Behavior

Given two or more exporters, `initTracing` wraps them in a `CompositeSpanExporter` that fans out each export to every child concurrently. The **same span instances** go to every backend, so run, DAG and node identities agree across MLflow and Foundry (FR-011, SC-007).

A one-element exporter list is unwrapped to the bare exporter, so selecting one backend adds no composite wrapper (SC-006). See [tracing-pipeline.md](./tracing-pipeline.md#normalizeexporter-and-the-1-unwrap-byte-for-byte-guarantee).

Foundry reads the framework's vendor-neutral `gen_ai.*` and framework-owned `ai.*` span attributes (cost, node identity, DAG and run identity) **as they are**; nothing is translated (FR-008/FR-009). Content-capture / PII gating (`ContentFilter`) is applied upstream during span enrichment and applies to every backend equally (FR-012); the Foundry exporter never re-filters.

### Domain events & metrics

`AiFoundryObserver` maps each `ObserverEvent` with the pure `mapEventToFoundry` (`foundry-event-mapping.ts`) and writes the result to the sink. It **never throws**: a failing sink or mapping is logged and swallowed, so it cannot break a run.

| Emission | Trigger | Carries |
|---|---|---|
| `fugue.run.summary` (event) | run-end | run duration and status |
| `fugue.route.decision` (event) | route-decided | chosen and pruned targets, whether the default was taken |
| `fugue.node.pruned` (event) | node-pruned | nodeId, reason |
| `fugue.run.latency_ms` (metric) | run-end | dimensioned by `dagId` |
| `fugue.node.latency_ms` (metric) | node-end | dimensioned by `dagId`, `nodeId` |
| `fugue.node.cache_hit` (metric) | `node-skipped` with `reason=checkpoint` | dimensioned by `dagId`, `nodeId` |

The bare `run-end` event carries only duration and status. A **full** run summary (node count, retry count, cache-hit count) needs the run's earlier events: an application builds it by buffering a run's events, calling `computeRunSummary(events, runEnd)` and emitting `mapRunSummaryToFoundry(summary, runEnd, { cacheHitCount })`, with `isCacheHit` as the cache-hit rule. Such a bridge must not also forward `run-end` to `AiFoundryObserver`, or the summary is emitted twice.

**Cost and token usage are on the span channel, not the event channel.** Observer events do not carry them; they reach Foundry as `ai.llm.cost_usd` and `gen_ai.usage.*` on LLM spans (see the [source-of-truth split](./tracing-pipeline.md#source-of-truth-split)). Only finite numbers are emitted, because Application Insights rejects `NaN` and `Infinity`.

---

## Fault Isolation

A failing or slow observability backend must not fail or delay a DAG run; export errors are logged, not propagated (FR-025, SC-009).

- **Off the critical path.** Export (single, dual, and the domain-event layer behind `BufferedObserver`) happens during the post-run tail-sampling flush (FR-028, SC-004).
- **One backend never affects another.** `CompositeSpanExporter` returns `SUCCESS` if **any** child succeeds and `FAILED` only if **every** child fails; a dead backend is isolated, counted and rate-limit-logged (FR-026, SC-007).
- **A hung backend cannot wedge the pipeline.** Each child's export is bounded by `EXPORT_SETTLE_TIMEOUT_MS` (30s); a callback that never fires counts as that child's failure.
- **Lifecycle never rejects.** `shutdown()` / `forceFlush()` fan out via `Promise.allSettled`; a partial failure is logged at `warn`, and a total outage is also logged once at `error`.
- **The Foundry exporter logs but propagates** inner failures, so the OTel SDK's retry and backoff see the true outcome.
- **The domain-event observer never throws.**

For the exact policy and counters (`childFailureCounts`, rate-limited logging), see [tracing-pipeline.md](./tracing-pipeline.md#compositespanexporter-fan-out-and-fault-isolation).

The Azure / Foundry SDKs the framework imports are hard dependencies, always installed (ADR-0047); an application that never builds a Foundry exporter never loads the Azure exporter SDK.
