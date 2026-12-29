# Observability Backends

Fugue emits two observability signals: execution **traces** (OpenTelemetry spans) and DAG **domain events and metrics** (`Observer` events). The host sends them to **MLflow**, to **Azure AI Foundry**, or to **both at once**, chosen by configuration.

This document covers how to select backends, how Foundry authentication works, what each backend receives, and how fan-out, sampling and fault isolation behave. For the trace pipeline internals see [tracing-pipeline.md](./tracing-pipeline.md). [`examples/observability-smoke`](../examples/observability-smoke/) proves a run reaches both backends end to end.

---

## Selecting backends

| Variable | Default | Meaning |
|---|---|---|
| `OBSERVABILITY_TRACE_BACKENDS` | unset (tracing off) | comma-separated `mlflow`, `foundry`, or both, in any order |
| `MLFLOW_TRACKING_URI` | — | MLflow server (http/https). Required when `mlflow` is selected |
| `MLFLOW_EXPERIMENT_ID` | `0` | MLflow experiment the traces go to |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | — | the Application Insights resource Foundry's Tracing tab reads. Required when `foundry` is selected, under both auth modes. Secret |
| `AZURE_AUTH_MODE` | `connection-string` | `connection-string` or `entra-id` (see [Authentication](#authentication-foundry)) |
| `TRACE_SAMPLE_RATIO` | `1` | share of successful, retry-free runs kept, 0–1. Runs with an error or a retry are always kept. Blank reads as unset (1), never as 0 |
| `TRACE_CONTENT` | `redacted` | what spans may carry of prompts, outputs, node data, tool calls and error messages: `redacted` (nothing), `pii-scrubbed` (the built-in scrubber), `full` |

```bash
# MLflow only
OBSERVABILITY_TRACE_BACKENDS=mlflow
MLFLOW_TRACKING_URI=http://mlflow:5000

# Foundry only
OBSERVABILITY_TRACE_BACKENDS=foundry
APPLICATIONINSIGHTS_CONNECTION_STRING="InstrumentationKey=…;IngestionEndpoint=https://….applicationinsights.azure.com/;…"

# Both: every span goes to each backend; MLflow keeps working beside Foundry
OBSERVABILITY_TRACE_BACKENDS=mlflow,foundry
```

Unset, the host runs untraced, exactly as before this setting existed. The selection is parsed into an **Observability Plan** (`packages/host/src/domain/observability-plan.ts`) at boot, **fail-closed**: a blank, unknown or repeated backend, a selected backend without its settings, a tracking URI that is not http(s), or a connection string without an `InstrumentationKey` refuses the boot, naming each offending key and never its value. A backend's setting (`MLFLOW_TRACKING_URI`, `MLFLOW_EXPERIMENT_ID`, `APPLICATIONINSIGHTS_CONNECTION_STRING`) present while that backend is not selected (say, a connection string with only `mlflow`) is not an error, but the host logs a warning that it is ignored; so does `OTEL_EXPORTER_OTLP_ENDPOINT`, which is no host setting (ADR-0115). Values are trimmed before they are checked, and the trimmed value is what the exporter gets. The parsed config carries the plan, so the shell that starts observability has nothing left to refuse.

Tenant workers inherit the supervisor's environment, so one setting covers every tenant. Each process names itself on all of its telemetry as `service.name = fugue-host`; a tenant worker adds its tenant as `service.namespace` (and `fugue.tenant`), which Application Insights shows as the role name `<tenant>.fugue-host`.

---

## What each backend receives

| | MLflow | Foundry (Application Insights) |
|---|---|---|
| Spans: run, node, LLM (`gen_ai.*` usage, `ai.llm.cost_usd`), capability, `ctx.tracer` | ✔ as MLflow traces | ✔ `dependencies` |
| Domain events: `fugue.run.summary`, `fugue.route.decision`, `fugue.node.pruned` | — | ✔ `customEvents` |
| Metrics: `fugue.run.latency_ms`, `fugue.node.latency_ms`, `fugue.node.cache_hit` | — | ✔ `customMetrics` |

Spans, events and metrics carry the same resource, so in Foundry they belong to one role.

### Domain events & metrics

When Foundry is selected, the host reports every run to a `FoundryRunSummaryObserver` over an Application Insights sink, wrapped in a `BufferedObserver`. Per event, it emits what `AiFoundryObserver` maps (`mapEventToFoundry`, the pure functional core); at `run-end` it emits the **full** run summary, computed from the run's buffered events:

| Emission | Trigger | Carries |
|---|---|---|
| `fugue.run.summary` (event) | run-end | runId, dagId, status; measurements durationMs, nodeCount, retryCount, cacheHitCount |
| `fugue.route.decision` (event) | route-decided | chosen and pruned targets, whether the default was taken |
| `fugue.node.pruned` (event) | node-pruned | nodeId, reason |
| `fugue.run.latency_ms` (metric) | run-end | dimensioned by `dagId` |
| `fugue.node.latency_ms` (metric) | node-end | dimensioned by `dagId`, `nodeId` |
| `fugue.node.cache_hit` (metric) | `node-skipped` with `reason=checkpoint` | dimensioned by `dagId`, `nodeId` |

**Cost and token usage are on the span channel, not the event channel**: observer events do not carry them; they reach Foundry as `ai.llm.cost_usd` and `gen_ai.usage.*` on LLM spans (see the [source-of-truth split](./tracing-pipeline.md#source-of-truth-split)). Only finite numbers are emitted, because Application Insights rejects `NaN` and `Infinity`.

The sink is an isolated Application Insights `TelemetryClient` (`useGlobalProviders: false`), so it never competes with the tracing pipeline for the process-global OTel provider. It is the only place the host imports `applicationinsights` (ADR-0047, ADR-0048).

### Seeing runs in the Foundry portal

Foundry's **Traces** view does not list every span in the resource: it lists GenAI agent invocations, matched to the agents registered in the project. So every fugue run is one:

- the run span `run:<dagId>` carries `gen_ai.operation.name = invoke_agent`, and the DAG id as `gen_ai.agent.id` and `gen_ai.agent.name`;
- an LLM node's span carries `gen_ai.operation.name = chat`, the model, token usage, cost, and who served it: `gen_ai.provider.name` (`anthropic`, `openai`, `azure.ai.openai`) with the older `gen_ai.system` beside it.

To list a DAG's runs under an agent, register the DAG once as an external agent: in the project, **Build → Agents → New agent → Link external agent**, with the **name and OpenTelemetry ID both the DAG id** (letters, digits and hyphens, at most 63 characters). Foundry stores only the registration; it never calls the host. Its traces then appear on that agent's **Traces** tab (Reader or Monitoring Reader on the Application Insights resource is enough to view them).

The domain events and metrics are not in Foundry's UI: query them in the Application Insights resource itself (Logs, Metrics), as above.

---

## Sampling: one decision per run

One `PersistencePolicy` decides for both signals: `anyOf(errorOnly(), hadRetry(), ratio(TRACE_SAMPLE_RATIO))`. The trace tail-sampler and the `BufferedObserver` each evaluate it once per run, over their own summary of it, so both summaries must agree on what the policy reads:

- `ratio` decides from a stable hash of the run id rather than a random draw;
- a retry is the same thing on both sides: a node attempted again, a repeated `node:<id>` span on one side and a repeated `node-start` on the other (`retriesAmong`). Several LLM calls inside one node are not retries.

So a run's spans and its domain events are kept or dropped together (FR-021, SC-010); a property test generates runs and checks both summaries decide alike.

---

## Authentication (Foundry)

Foundry's Tracing tab reads from an **Application Insights** resource, so both the span exporter and the event sink authenticate to Application Insights.

| `AZURE_AUTH_MODE` | Auth governed by | Connection string |
|---|---|---|
| `connection-string` (default) | the connection string itself | required |
| `entra-id` | `DefaultAzureCredential` (managed identity, workload identity, environment, Azure CLI…), one per Foundry target, shared by its exporter and its sink | **still required** |

**Supply the connection string in both modes.** The Azure Monitor SDK reads the ingestion endpoint from it; Entra ID governs *authentication*, not *endpoint discovery*. Under Entra ID the identity needs the **Monitoring Metrics Publisher** role on the Application Insights resource.

The connection string is on the Application Insights resource's **Overview** page; Foundry's Tracing tab shows which resource a project is connected to.

---

## Fan-out / Dual-Export Behavior

With both backends selected, `initTracing` wraps their exporters in a `CompositeSpanExporter` that fans out each export to every child concurrently, handing the **same span instances** to each, so run, DAG and node identities agree across MLflow and Foundry (FR-011, SC-007). One backend adds no composite wrapper (SC-006); see [tracing-pipeline.md](./tracing-pipeline.md#normalizeexporter-and-the-1-unwrap-byte-for-byte-guarantee).

Foundry reads the framework's vendor-neutral `gen_ai.*` and framework-owned `ai.*` span attributes as they are; nothing is translated (FR-008/FR-009). Content gating (`TRACE_CONTENT`) happens once, in front of both exporters (FR-012); [the content gate](./tracing-pipeline.md#the-content-gate) lists what it covers.

---

## Fault Isolation

A failing or slow observability backend must not fail or delay a DAG run; export errors are logged, not propagated (FR-025, SC-009).

- **At boot.** A backend whose exporter (or, for Foundry, sink) cannot be built is dropped with an error log and the others keep exporting; if none remains, or the pipeline cannot start, the host runs untraced and says so. Configuration mistakes are refused earlier, by the plan.
- **Off the critical path.** Export happens during the post-run tail-sampling flush (FR-028, SC-004).
- **One backend never affects another.** `CompositeSpanExporter` returns `SUCCESS` if **any** child succeeds and `FAILED` only if **every** child fails; a dead backend is isolated, counted and rate-limit-logged (FR-026, SC-007).
- **A hung backend cannot wedge the pipeline.** Each child's export is bounded by `EXPORT_SETTLE_TIMEOUT_MS` (30s).
- **The domain-event observers never throw.**
- **Shutdown drains, in order, once, and never rejects.** On SIGTERM the host flushes and stops the tracing pipeline, then closes the observers and flushes the Application Insights client; a failing step is logged and the next still runs. A second exit path asking for the drain awaits the first.
- **Diagnostics are structured.** The framework's warnings (export failures, swallowed observer faults, a span lost because the tracer could not open or activate it) go to the host's JSON log; debug-level detail does not.

For the exact policy and counters (`childFailureCounts`, rate-limited logging), see [tracing-pipeline.md](./tracing-pipeline.md#compositespanexporter-fan-out-and-fault-isolation).

---

## Embedding the framework without the host

An application that calls `runDag` itself composes the same pieces the host does (`packages/host/src/adapters/observability.ts` is the reference):

1. Build the exporters: `createMlflowExporter({ url, experimentId })`, `createAzureMonitorExporter({ auth })`, or both.
2. Build one `PersistencePolicy` and call `initTracing({ exporter: [...], policy, contentFilter, resource })`; `resource` names the service, and `contentFilter` decides what text the exporters may see. Build the runs' `NodeContext` with the handle's `contentFilter`.
3. For Foundry, build a `FoundryTelemetrySink` adapter (the framework never imports `applicationinsights`), and pass `new BufferedObserver(new FoundryRunSummaryObserver(sink), policy)` — **the same policy instance** — as the run's observer, `otelTracer` as its tracer.
4. On shutdown: the tracing handle's `shutdown()` (it releases the OTel globals even if it rejects), then the observers' `close()`, then the sink's `flush()`.
