#!/usr/bin/env bun
/**
 * Observability smoke driver — the I/O half (the decisions are in smoke-logic.ts).
 *
 *   bun smoke.ts run                 POST /dags/observability-triage/run, print the run id
 *   bun smoke.ts verify <runId> <since-iso>
 *                                    poll MLflow and Application Insights until that run's
 *                                    trace, events and metrics have all arrived, or time out
 *
 * `run.sh` drives both around a host it boots. Env:
 *   ADMIN_TOKEN                            (run) the host's admin bearer
 *   SMOKE_BASE_URL                         (run) default http://localhost:3311
 *   OBSERVABILITY_TRACE_BACKENDS           (verify) which backends to check; default mlflow,foundry
 *   MLFLOW_TRACKING_URI, MLFLOW_EXPERIMENT_ID   (verify, mlflow)
 *   APPLICATIONINSIGHTS_CONNECTION_STRING  (verify, foundry) — the app is read from its ApplicationId;
 *                                          the query runs as your `az login`
 *   SMOKE_VERIFY_TIMEOUT_S                 (verify) default 420: App Insights ingestion takes minutes
 */

import {
  applicationIdOf,
  findMlflowTrace,
  foundryMissing,
  foundryRunQuery,
  parseQueryId,
  parseRunResponse,
  summarizeFoundryRows,
  type QueryId,
} from "./smoke-logic.js";

const DAG_ID = "observability-triage";
const ROLE = "fugue-host";
const MESSAGE =
  "I was charged twice for my December invoice and need a refund today. You can reach me at jane@example.com.";

const fail = (message: string): never => {
  console.error(`✖ ${message}`);
  process.exit(1);
};

const required = (name: string): string => process.env[name] ?? fail(`${name} is required`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const readJson = async (what: string, response: Response): Promise<unknown> => {
  const text = await response.text();
  if (!response.ok) fail(`${what} → HTTP ${response.status}: ${text.slice(0, 300)}`);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return fail(`${what} → not JSON: ${text.slice(0, 200)}`);
  }
};

const run = async (): Promise<void> => {
  const base = process.env.SMOKE_BASE_URL ?? "http://localhost:3311";
  const response = await fetch(`${base}/dags/${DAG_ID}/run`, {
    method: "POST",
    headers: { Authorization: `Bearer ${required("ADMIN_TOKEN")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message: MESSAGE }),
  });
  const parsed = parseRunResponse(await readJson(`POST /dags/${DAG_ID}/run`, response));
  if (!parsed.ok) fail(parsed.error);
  if (parsed.ok) {
    console.error(`▶ Run ${parsed.value.runId} completed: ${JSON.stringify(parsed.value.output)}`);
    console.log(parsed.value.runId);
  }
};

/** Poll `probe` every 15s until it reports nothing missing or the deadline passes. */
const until = async (what: string, deadline: number, probe: () => Promise<readonly string[]>): Promise<void> => {
  for (;;) {
    const missing = await probe();
    if (missing.length === 0) {
      console.error(`✔ ${what}`);
      return;
    }
    if (Date.now() > deadline) fail(`${what}: still missing after the timeout — ${missing.join(", ")}`);
    console.error(`… ${what}: waiting for ${missing.join(", ")}`);
    await sleep(15_000);
  }
};

const mlflowProbe = (runId: QueryId) => async (): Promise<readonly string[]> => {
  const uri = required("MLFLOW_TRACKING_URI").replace(/\/$/, "");
  const response = await fetch(`${uri}/api/3.0/mlflow/traces/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      locations: [{ type: "MLFLOW_EXPERIMENT", mlflow_experiment: { experiment_id: process.env.MLFLOW_EXPERIMENT_ID ?? "0" } }],
      max_results: 50,
      order_by: ["timestamp_ms DESC"],
    }),
  });
  const finding = findMlflowTrace(await readJson("MLflow trace search", response), runId);
  if (!finding.ok) return fail(finding.error);
  if (finding.value.kind === "absent") return ["the run's trace"];
  console.error(`  MLflow trace ${finding.value.traceId} (${finding.value.state}), token usage ${finding.value.tokenUsage}`);
  return [];
};

const appInsightsQuery = async (appId: QueryId, query: string): Promise<unknown> => {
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
  if (code !== 0) return fail(`az rest (Application Insights query) exited ${code}: ${stderr.trim().slice(0, 400)}`);
  const parsed: unknown = JSON.parse(stdout);
  return parsed;
};

const foundryProbe = (runId: QueryId, since: Date) => async (): Promise<readonly string[]> => {
  const appId = applicationIdOf(required("APPLICATIONINSIGHTS_CONNECTION_STRING"));
  if (!appId.ok) return fail(appId.error);
  const dagId = parseQueryId(DAG_ID);
  if (!dagId.ok) return fail(dagId.error);
  const finding = summarizeFoundryRows(await appInsightsQuery(appId.value, foundryRunQuery(runId, dagId.value, since)));
  if (!finding.ok) return fail(finding.error);
  const missing = foundryMissing(finding.value, dagId.value, ROLE);
  if (missing.length === 0) {
    const { spans, events, metrics } = finding.value;
    console.error(`  Foundry spans [${spans.join(", ")}], events [${events.join(", ")}], metrics [${metrics.join(", ")}]`);
  }
  return missing;
};

const verify = async (rawRunId: string | undefined, rawSince: string | undefined): Promise<void> => {
  const runId = parseQueryId(rawRunId ?? "");
  if (!runId.ok) return fail(`usage: bun smoke.ts verify <runId> <since-iso> (${runId.error})`);
  const since = new Date(rawSince ?? "");
  if (Number.isNaN(since.getTime())) return fail("usage: bun smoke.ts verify <runId> <since-iso>");
  const backends = (process.env.OBSERVABILITY_TRACE_BACKENDS ?? "mlflow,foundry").split(",").map((b) => b.trim());
  const deadline = Date.now() + Number(process.env.SMOKE_VERIFY_TIMEOUT_S ?? "420") * 1000;

  if (backends.includes("mlflow")) await until("MLflow has the run's trace", deadline, mlflowProbe(runId.value));
  if (backends.includes("foundry")) {
    await until("Foundry has the run's spans, events and metrics under one role", deadline, foundryProbe(runId.value, since));
  }
};

const [command, ...args] = process.argv.slice(2);
if (command === "run") await run();
else if (command === "verify") await verify(args[0], args[1]);
else fail("usage: bun smoke.ts run | verify <runId> <since-iso>");
