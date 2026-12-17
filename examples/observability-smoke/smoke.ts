#!/usr/bin/env bun
/**
 * Observability smoke driver — the I/O half (the decisions are in smoke-logic.ts).
 *
 *   bun smoke.ts run                 POST /dags/observability-triage/run, print the run id
 *   bun smoke.ts verify <runId> <since-iso>
 *                                    poll MLflow and Application Insights until that run's
 *                                    trace, events and metrics have all arrived, or time out
 *   bun smoke.ts backends            print OBSERVABILITY_TRACE_BACKENDS normalized
 *                                    (space-separated), or refuse it; run.sh reads this
 *
 * `run.sh` drives these around a host it boots. Env:
 *   ADMIN_TOKEN                            (run) the host's admin bearer
 *   SMOKE_BASE_URL                         (run) default http://localhost:3311
 *   OBSERVABILITY_TRACE_BACKENDS           (verify, backends) which backends; default mlflow,foundry
 *   MLFLOW_TRACKING_URI, MLFLOW_EXPERIMENT_ID   (verify, mlflow)
 *   APPLICATIONINSIGHTS_CONNECTION_STRING  (verify, foundry) — the app is read from its ApplicationId;
 *                                          the query runs as your `az login`
 *   SMOKE_VERIFY_TIMEOUT_S                 (verify) each backend's budget, default 420: App Insights
 *                                          ingestion takes minutes
 *
 * Every step returns a Result; the top-level `exitWith` is the one place that
 * prints an error and exits (progress lines go to stderr as they happen).
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import {
  backendsLine,
  expectationOf,
  findMlflowTrace,
  foundryMissing,
  foundryRunQuery,
  mlflowProgress,
  parseJson,
  parseRunResponse,
  progressOf,
  renderSmokeError,
  summarizeFoundryRows,
  until,
  verifySettingsOf,
  type AppId,
  type Expectation,
  type PollClock,
  type Progress,
  type RunId,
  type SmokeError,
  type VerifyTarget,
} from "./smoke-logic.js";

const EXPECTATION = expectationOf({
  dagId: "observability-triage",
  llmNodeId: "classify",
  role: "fugue-host",
  event: "fugue.run.summary",
  metric: "fugue.run.latency_ms",
});
const MESSAGE =
  "I was charged twice for my December invoice and need a refund today. You can reach me at jane@example.com.";
const POLL_INTERVAL_MS = 15_000;

const CLOCK: PollClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

type Probe = () => Promise<Result<Progress, SmokeError>>;

const required = (name: string): Result<string, SmokeError> => {
  const value = process.env[name];
  return value === undefined || value === "" ? err({ kind: "missing-env", name }) : ok(value);
};

const readJson = async (what: string, response: Response): Promise<Result<unknown, SmokeError>> => {
  const text = await response.text();
  return response.ok ? parseJson(what, text) : err({ kind: "http", what, status: response.status, preview: text.slice(0, 300) });
};

const run = async (expectation: Expectation): Promise<Result<void, SmokeError>> => {
  const token = required("ADMIN_TOKEN");
  if (!token.ok) return token;
  const base = process.env.SMOKE_BASE_URL ?? "http://localhost:3311";
  const what = `POST /dags/${expectation.dagId}/run`;
  const response = await fetch(`${base}/dags/${expectation.dagId}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message: MESSAGE }),
  });
  const body = await readJson(what, response);
  if (!body.ok) return body;
  const parsed = parseRunResponse(body.value);
  if (!parsed.ok) return parsed;
  console.error(`▶ Run ${parsed.value.runId} completed: ${JSON.stringify(parsed.value.output)}`);
  console.log(parsed.value.runId);
  return ok(undefined);
};

const mlflowProbe = (uri: string, experimentId: string, runId: RunId): Probe => async () => {
  const response = await fetch(`${uri}/api/3.0/mlflow/traces/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      locations: [{ type: "MLFLOW_EXPERIMENT", mlflow_experiment: { experiment_id: experimentId } }],
      max_results: 50,
      order_by: ["timestamp_ms DESC"],
    }),
  });
  const body = await readJson("MLflow trace search", response);
  if (!body.ok) return body;
  const finding = findMlflowTrace(body.value, runId);
  if (!finding.ok) return finding;
  const progress = mlflowProgress(finding.value);
  if (progress.kind === "complete" && finding.value.kind === "found") {
    console.error(`  MLflow trace ${finding.value.traceId} (${finding.value.state}), token usage ${finding.value.tokenUsage}`);
  }
  return ok(progress);
};

const appInsightsQuery = async (appId: AppId, query: string): Promise<Result<unknown, SmokeError>> => {
  const proc = Bun.spawn(
    [
      "az", "rest", "--method", "post",
      "--resource", "https://api.applicationinsights.io",
      "--url", `https://api.applicationinsights.io/v1/apps/${appId}/query`,
      "--body", JSON.stringify({ query }),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return code === 0 ? parseJson("az rest (Application Insights query)", stdout) : err({ kind: "az-exit", code, stderr: stderr.trim().slice(0, 400) });
};

const foundryProbe = (appId: AppId, runId: RunId, expectation: Expectation, since: Date): Probe => async () => {
  const rows = await appInsightsQuery(appId, foundryRunQuery(runId, expectation.dagId, since));
  if (!rows.ok) return rows;
  const finding = summarizeFoundryRows(rows.value);
  if (!finding.ok) return finding;
  const progress = progressOf(foundryMissing(finding.value, expectation));
  if (progress.kind === "complete") {
    const { spans, events, metrics } = finding.value;
    console.error(`  Foundry spans [${spans.join(", ")}], events [${events.join(", ")}], metrics [${metrics.join(", ")}]`);
  }
  return ok(progress);
};

const poll = async (what: string, budgetMs: number, probe: Probe): Promise<Result<void, SmokeError>> => {
  const done = await until(what, { budgetMs, intervalMs: POLL_INTERVAL_MS }, CLOCK, probe, (missing) =>
    console.error(`… ${what}: waiting for ${missing.join(", ")}`));
  if (done.ok) console.error(`✔ ${what}`);
  return done;
};

/** The probe and its message for one parsed target. */
const checkOf = (target: VerifyTarget, runId: RunId, since: Date, expectation: Expectation): { what: string; probe: Probe } =>
  match(target)
    .with({ kind: "mlflow" }, ({ uri, experimentId }) => ({
      what: "MLflow has the run's trace",
      probe: mlflowProbe(uri, experimentId, runId),
    }))
    .with({ kind: "foundry" }, ({ appId }) => ({
      what: "Foundry has the run's spans, events and metrics under one role",
      probe: foundryProbe(appId, runId, expectation, since),
    }))
    .exhaustive();

const verify = async (expectation: Expectation, args: readonly string[]): Promise<Result<void, SmokeError>> => {
  const settings = verifySettingsOf(process.env, args);
  if (!settings.ok) return settings;
  const { runId, since, budgetMs, targets } = settings.value;
  for (const target of targets) {
    const { what, probe } = checkOf(target, runId, since, expectation);
    const done = await poll(what, budgetMs, probe);
    if (!done.ok) return done;
  }
  return ok(undefined);
};

const backends = (): Result<void, SmokeError> => {
  const line = backendsLine(process.env.OBSERVABILITY_TRACE_BACKENDS ?? "mlflow,foundry");
  if (!line.ok) return line;
  console.log(line.value);
  return ok(undefined);
};

const main = async (): Promise<Result<void, SmokeError>> => {
  if (!EXPECTATION.ok) return EXPECTATION;
  const [command, ...args] = process.argv.slice(2);
  if (command === "run") return run(EXPECTATION.value);
  if (command === "verify") return verify(EXPECTATION.value, args);
  if (command === "backends") return backends();
  return err({ kind: "usage", cause: null });
};

function exitWith(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}

const outcome = await main();
if (!outcome.ok) exitWith(renderSmokeError(outcome.error));
