# ADR-0115: The host composes its observability backends from configuration

## Status
Accepted (2026-12-17). Supersedes [ADR-0050](0050-backend-selection-in-app-config.md), whose app-config selection left with the customer-summary app. Amends [ADR-0043](0043-otel-tracing-for-host-operations.md) and [ADR-0048](0048-domain-events-via-applicationinsights-sdk.md); each carries a dated amendment.

## Context

Until now only the customer-summary app wired observability: it chose trace backends from its own config, built the Azure Monitor exporter, adapted `applicationinsights` to the framework's `FoundryTelemetrySink` port, and bridged the full run summary. When the app was removed, the host was left running every DAG with `noopTracer` and no observer, and two settings promised telemetry that nothing delivered: `MLFLOW_TRACKING_URI`/`MLFLOW_EXPERIMENT_ID` were parsed and never read, and the OTLP export ADR-0043 planned, configured by OTEL_EXPORTER_OTLP_ENDPOINT, was parsed but never built. A DAG run on the host reached no backend.

Wiring it exposed four framework defects the app had hidden:

- **`ratio(p)` drew a fresh random number per evaluation.** The trace tail-sampler and the `BufferedObserver` each evaluate the one shared policy per run, so below `p = 1` a run's spans and its domain events were kept or dropped independently — the orphaned events sharing the policy was meant to prevent (FR-021, SC-010).
- **`TracingHandle.shutdown()` left the process-global OTel registrations in place.** A later `initTracing` in the same process could not register, and every span went to the shut-down provider.
- **The Application Insights client named no service.** Its events and metrics reached Foundry as `unknown_service:bun` while the spans of the same run said something else, so Foundry showed one host as two.
- **The two summaries the shared policy judges disagreed on what a retry is.** The tail-sampler counted any repeated span name (several LLM calls in one node) as a retry and every span as a node; the `BufferedObserver` counted repeated `node-start`s per node. Under `hadRetry()` a run's spans could be kept while its events were dropped.

## Options Considered

1. **Keep observability an embedder concern.** The framework already has the pieces. But the host is how DAGs are deployed; a host operator could not get a trace without writing a host of their own.
2. **Configure OpenTelemetry through its standard `OTEL_*` environment.** Familiar, but it covers neither the Application Insights event channel nor the shared sampling decision, and MLflow needs its experiment header.
3. **A host-owned, fail-closed selection — `OBSERVABILITY_TRACE_BACKENDS` = `mlflow`, `foundry` or both — planned by a pure function and built by one shell.**

## Decision

Option 3.

- **The plan** (`packages/host/src/domain/observability-plan.ts`) is pure: `observabilityPlanOf(config)` answers `off`, or `exporting` with a non-empty, ordered target per backend (values trimmed: what was checked is what reaches the exporter), the sample ratio and the content mode — or every issue, each at its key, never echoing a value. The config parse refuses the boot through it (`observabilityIssues`) and the parsed `HostConfig` carries the plan as `observability`, so an incomplete selection never starts a host and nothing downstream decides again. Unset means off: a host that sets nothing behaves as before. Settings without effect are listed with why (a backend not selected; `OTEL_EXPORTER_OTLP_ENDPOINT`, no host setting) and the shell warns about them.
- **The shell** (`packages/host/src/adapters/observability.ts`) builds an exporter per target and, for Foundry, the Application Insights sink (`app-insights-sink.ts`, the host's only `applicationinsights` import) — under `entra-id` over one credential the two share. Both backends together fan out through the framework's `CompositeSpanExporter`, so MLflow keeps working beside Foundry. A target that cannot be built is dropped with an error log; with none left, or a pipeline that cannot start, the host runs untraced and says so.
- **Every run gets the shell's tracer, observer and content filter** through `SharedInfra`: `otelTracer` (the framework's new OTel adapter of the `Tracer` port), a `BufferedObserver` over the `FoundryRunSummaryObserver` (moved from the app into the framework) sharing the tail-sampler's policy, and the `TRACE_CONTENT` filter (`redacted` by default).
- **Each run is a GenAI agent invocation** of its DAG: the run span carries `gen_ai.operation.name = invoke_agent` and the DAG id as `gen_ai.agent.id`/`gen_ai.agent.name`, and LLM spans name their provider (`gen_ai.provider.name`, with the older `gen_ai.system`). Foundry's Traces view lists only such traces, matched to an agent registered (as an external agent) under the DAG id; without these attributes a host's runs reached Application Insights but never showed in Foundry.
- **Each process names itself**: `service.name = fugue-host`, and a tenant worker its tenant as `service.namespace`. The same resource goes to the span pipeline (`initTracing({ resource })`) and to the Application Insights client (`config.azureMonitorOpenTelemetryOptions.resource`, via the framework's `otelResourceOf`), so spans, events and metrics share one role.
- **Shutdown drains** on every exit path of both entrypoints, through one lifecycle (`withObservability`, `entrypoint-wiring.ts`): the tracing pipeline, then the observers, then the sink; a failing step is logged and never stops the next, and the drain runs once however many exit paths ask for it.
- **The framework defects are fixed at their source**: `ratio` decides from a stable hash of the run id; `shutdown()` releases the OTel globals, even when the SDK's shutdown rejects; both summaries count a retry as a repeated `node:<id>` span or `node-start` through one function (`retriesAmong`); the framework's diagnostics go to the host's JSON log, and a span lost to a broken tracer is a warning there (once per cause, then debug).
- OTEL_EXPORTER_OTLP_ENDPOINT is removed from the host config: the SDK ignores it when span processors are given explicitly, so it could only ever mislead.

## Consequences

**Positive:**
- A host operator gets traces in MLflow, Foundry or both, and Foundry's run summaries and metrics, from environment variables alone. [`examples/observability-smoke`](../../examples/observability-smoke/) proves one run reaches both, end to end, against live backends.
- A misconfiguration fails the boot with the key to fix, instead of a host that silently exports nothing.
- Below a sample ratio of 1, a kept run is kept on both channels.

**Negative:**
- The host now carries the `applicationinsights` and `@azure/identity` dependencies (ADR-0047's placement rule: where the import is). They are loaded when a Foundry target is built, never with the host module: loaded eagerly they cost every worker, traced or not, about 35 MB of resident memory and 0.35 s of startup.
- Only MLflow and Foundry are selectable. A generic OTLP collector (Jaeger, Tempo, a vendor gateway) is not yet a backend; adding one is a third `TraceTarget` arm and one exporter factory.
- ADR-0043's host-level spans (`host.request`, `host.concurrency.acquire`, …) are still not built: traces start at the framework's `run:<dagId>` span.
- The plan is decided by the config's cross-field check and again when the parse attaches it (pure and equal by construction), and `HostConfig` still carries the raw observability settings beside the plan. Deciding once and narrowing the type to the plan touches every config consumer; left for its own change.
- An uncaught exception exits without draining observability (`packages/host/src/lifecycle/signals.ts` exits fail-fast), and the drain-on-every-exit rule is still spread over each entrypoint's shutdown hook and failed-boot branch. A shared teardown bracket with a bounded crash drain is the follow-up.
- `FoundryRunSummaryObserver` buffers each run's events a second time inside the `BufferedObserver` that already holds them, with its own TTL sweep and clock guard. Collapsing the two is a deepening of the framework's observer module (`buffered.ts` and the summary observer's standalone contract), left for its own change.
