# Observability smoke

Proves a host run's telemetry reaches **MLflow** and **Azure AI Foundry** at the same time: the trace in both, and Foundry's domain events and metrics, all under the host's own service name.

## Run it

```bash
with-secrets azure-foundry -- bun run observability:smoke
# or, with the Foundry variables exported some other way:
bash examples/observability-smoke/run.sh
```

It needs the model environment (`AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_MODEL`) and podman. With `foundry` selected it also needs `APPLICATIONINSIGHTS_CONNECTION_STRING` and an `az login` that can read the Application Insights resource (the check queries it as you). `az` is in the nix dev shell. Expected tail:

```
▶ Run e72c4a42-… completed: {"category":"billing","urgency":"high",…,"queue":"billing-priority"}
• Stopping the host (SIGTERM drains spans and events)…
  MLflow trace tr-… (OK), token usage {"input_tokens": 146, "output_tokens": 28, "total_tokens": 174}
✔ MLflow has the run's trace
  Foundry spans [node:classify, node:route, run:observability-triage], events [fugue.run.summary], metrics [fugue.node.latency_ms, fugue.run.latency_ms]
✔ Foundry has the run's spans, events and metrics under one role
✅ Run e72c4a42-… reached [mlflow,foundry]
```

Application Insights ingestion takes one to a few minutes, so each backend's check polls on its own budget (`SMOKE_VERIFY_TIMEOUT_S` seconds each, default 420). A malformed answer from a backend fails at once rather than being retried.

## What it exercises

| Step | Mechanism |
|------|-----------|
| Boot | the host with `OBSERVABILITY_TRACE_BACKENDS=mlflow,foundry` and `TRACE_CONTENT=pii-scrubbed`; it must log `Tracing on` naming every requested backend (a backend the host dropped fails the smoke, and the host log is printed) |
| Run | `POST /dags/observability-triage/run`: `classify` calls the model (an LLM span with `gen_ai.*` usage and `ai.llm.cost_usd`), `route` is a plain transform |
| Drain | SIGTERM: the host flushes the tracing pipeline, then the Application Insights client; a failed drain step fails the smoke |
| MLflow | `POST /api/3.0/mlflow/traces/search` finds the trace whose root previews the run's `ai.run.id` |
| Foundry | one KQL query over `dependencies`, `customEvents` and `customMetrics` must show the root and `node:classify` spans, `fugue.run.summary`, `fugue.run.latency_ms`, and no role name but `fugue-host` |

MLflow is started from `infra/compose.yaml` when it is not already up, and stopped again on exit only if this run started it. Redis: whatever already answers on `REDIS_PORT` (default 6390, chosen to stay clear of the usual 6379) is reused; otherwise a throwaway container is started and stopped on exit. Check one backend with `OBSERVABILITY_TRACE_BACKENDS=foundry` (or `mlflow`); an unknown, blank or repeated entry is refused.

## Files

```
dags/demo/triage/dag.ts         classify[llm] → route[transform]
dags/demo/triage/fugue.yaml     team: demo
dags/demo/triage/prompts/       the triage prompt
run.sh                          boot, run, drain, verify; cleans up what it started
smoke.ts                        the driver (run | verify); I/O only, the one place that prints errors and exits
smoke-logic.ts                  parsing, the "arrived complete?" decisions, the poll loop (clock injected)
smoke-logic.test.ts             their tests — no host, no network, a fake clock
```
