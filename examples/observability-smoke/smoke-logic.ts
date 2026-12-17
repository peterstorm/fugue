/**
 * The decisions of the observability smoke: parse what the environment, the
 * host, MLflow and Application Insights answer, decide whether one run arrived
 * complete, and poll until it has. No I/O of its own — `smoke.ts` does the
 * requests and is the one place that prints and exits; `until` takes its clock
 * and sleep as parameters. Tested in smoke-logic.test.ts.
 */

import { match } from "ts-pattern";
import { z } from "zod";
import { err, ok, type Result } from "@fuguejs/framework";

// ── Errors ───────────────────────────────────────────────────────────────────

export type TraceBackend = "mlflow" | "foundry";
export type ResponseSource = "host" | "mlflow" | "appinsights";

/** Every way the smoke can fail, rendered to text once, at the edge (`renderSmokeError`). */
export type SmokeError =
  | { readonly kind: "usage"; readonly detail: string }
  | { readonly kind: "missing-env"; readonly name: string }
  | { readonly kind: "bad-id"; readonly raw: string }
  | { readonly kind: "bad-backends"; readonly issues: readonly string[] }
  | { readonly kind: "bad-timeout"; readonly raw: string }
  | { readonly kind: "no-application-id" }
  | { readonly kind: "http"; readonly what: string; readonly status: number; readonly preview: string }
  | { readonly kind: "not-json"; readonly what: string; readonly preview: string }
  | { readonly kind: "az-exit"; readonly code: number; readonly stderr: string }
  | { readonly kind: "bad-response"; readonly source: ResponseSource; readonly issues: readonly string[] }
  | { readonly kind: "timeout"; readonly what: string; readonly missing: readonly string[] };

export const renderSmokeError = (e: SmokeError): string =>
  match(e)
    .with({ kind: "usage" }, ({ detail }) =>
      `usage: bun smoke.ts run | verify <runId> <since-iso>${detail === "" ? "" : ` (${detail})`}`)
    .with({ kind: "missing-env" }, ({ name }) => `${name} is required`)
    .with({ kind: "bad-id" }, ({ raw }) => `not a plain id: ${JSON.stringify(raw.slice(0, 40))}`)
    .with({ kind: "bad-backends" }, ({ issues }) => `OBSERVABILITY_TRACE_BACKENDS: ${issues.join("; ")}`)
    .with({ kind: "bad-timeout" }, ({ raw }) =>
      `SMOKE_VERIFY_TIMEOUT_S must be a positive whole number of seconds, got ${JSON.stringify(raw.slice(0, 20))}`)
    .with({ kind: "no-application-id" }, () => "the connection string has no ApplicationId")
    .with({ kind: "http" }, ({ what, status, preview }) => `${what} → HTTP ${status}: ${preview}`)
    .with({ kind: "not-json" }, ({ what, preview }) => `${what} → not JSON: ${preview}`)
    .with({ kind: "az-exit" }, ({ code, stderr }) => `az rest (Application Insights query) exited ${code}: ${stderr}`)
    .with({ kind: "bad-response" }, ({ source, issues }) =>
      `unexpected ${RESPONSE_NAMES[source]} response: ${issues.join("; ")}`)
    .with({ kind: "timeout" }, ({ what, missing }) => `${what}: still missing after the timeout — ${missing.join(", ")}`)
    .exhaustive();

const RESPONSE_NAMES: Readonly<Record<ResponseSource, string>> = {
  host: "run",
  mlflow: "MLflow search",
  appinsights: "Application Insights",
};

const issuesOf = (error: z.ZodError): readonly string[] =>
  error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);

/** The text of a response body as JSON, or a `not-json` error naming `what` answered it. */
export const parseJson = (what: string, text: string): Result<unknown, SmokeError> => {
  try {
    const parsed: unknown = JSON.parse(text);
    return ok(parsed);
  } catch {
    return err({ kind: "not-json", what, preview: text.slice(0, 200) });
  }
};

// ── Identifiers safe to place in a query ─────────────────────────────────────

declare const queryIdBrand: unique symbol;
/** An id made only of letters, digits, `-` and `_`: safe inside a KQL string literal and a URL path. */
export type QueryId = string & { readonly [queryIdBrand]: "QueryId" };

declare const runIdBrand: unique symbol;
declare const dagIdBrand: unique symbol;
declare const appIdBrand: unique symbol;
declare const roleBrand: unique symbol;
/** A run id (the host's answer, or the command line). */
export type RunId = QueryId & { readonly [runIdBrand]: "RunId" };
/** The DAG the smoke runs. */
export type DagId = QueryId & { readonly [dagIdBrand]: "DagId" };
/** The Application Insights app the query API addresses. */
export type AppId = QueryId & { readonly [appIdBrand]: "AppId" };
/** The role name (`cloud_RoleName`) every row must carry. */
export type ServiceRole = string & { readonly [roleBrand]: "ServiceRole" };

const QUERY_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const parseQueryId = (raw: string): Result<QueryId, SmokeError> =>
  QUERY_ID.test(raw) ? ok(raw as QueryId) : err({ kind: "bad-id", raw });

export const parseRunId = (raw: string): Result<RunId, SmokeError> => parseQueryId(raw) as Result<RunId, SmokeError>;
export const parseDagId = (raw: string): Result<DagId, SmokeError> => parseQueryId(raw) as Result<DagId, SmokeError>;
const parseAppId = (raw: string): Result<AppId, SmokeError> => parseQueryId(raw) as Result<AppId, SmokeError>;

const parseServiceRole = (raw: string): Result<ServiceRole, SmokeError> =>
  raw.trim() === "" ? err({ kind: "bad-id", raw }) : ok(raw as ServiceRole);

// ── Settings ─────────────────────────────────────────────────────────────────

const BACKENDS: readonly TraceBackend[] = ["mlflow", "foundry"];
const isBackend = (raw: string): raw is TraceBackend => (BACKENDS as readonly string[]).includes(raw);

/**
 * The backends to check, the way the host reads OBSERVABILITY_TRACE_BACKENDS:
 * comma-separated, trimmed, non-empty, no unknown or repeated entry.
 */
export const parseBackends = (raw: string): Result<readonly [TraceBackend, ...TraceBackend[]], SmokeError> => {
  const entries = raw.split(",").map((e) => e.trim());
  const issues = entries.flatMap((entry, i): string[] => {
    if (entry === "") return [`entry ${i + 1} is blank`];
    if (!isBackend(entry)) return [`unknown backend ${JSON.stringify(entry.slice(0, 40))} (expected mlflow or foundry)`];
    return entries.indexOf(entry) === i ? [] : [`${entry} is listed twice`];
  });
  const [head, ...tail] = entries.filter(isBackend);
  if (issues.length > 0 || head === undefined) return err({ kind: "bad-backends", issues: issues.length > 0 ? issues : ["no backend selected"] });
  return ok([head, ...tail]);
};

/** A verify budget in seconds: a positive whole number. */
export const parseTimeoutSeconds = (raw: string): Result<number, SmokeError> => {
  const trimmed = raw.trim();
  return /^[1-9][0-9]*$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))
    ? ok(Number(trimmed))
    : err({ kind: "bad-timeout", raw });
};

// ── What one complete run leaves behind ──────────────────────────────────────

/** The facts that define "the run arrived complete", stated once. */
export type Expectation = {
  readonly dagId: DagId;
  /** The DAG's LLM node: its span must arrive. */
  readonly llmNodeId: QueryId;
  readonly role: ServiceRole;
  readonly event: string;
  readonly metric: string;
};

export const expectationOf = (raw: {
  readonly dagId: string;
  readonly llmNodeId: string;
  readonly role: string;
  readonly event: string;
  readonly metric: string;
}): Result<Expectation, SmokeError> => {
  const dagId = parseDagId(raw.dagId);
  if (!dagId.ok) return dagId;
  const llmNodeId = parseQueryId(raw.llmNodeId);
  if (!llmNodeId.ok) return llmNodeId;
  const role = parseServiceRole(raw.role);
  if (!role.ok) return role;
  return ok({ dagId: dagId.value, llmNodeId: llmNodeId.value, role: role.value, event: raw.event, metric: raw.metric });
};

// ── The host's answer to POST /dags/:id/run ──────────────────────────────────

const RunResponseSchema = z.object({ ok: z.literal(true), runId: z.string(), data: z.unknown() });

export const parseRunResponse = (raw: unknown): Result<{ runId: RunId; output: unknown }, SmokeError> => {
  const parsed = RunResponseSchema.safeParse(raw);
  if (!parsed.success) return err({ kind: "bad-response", source: "host", issues: issuesOf(parsed.error) });
  const runId = parseRunId(parsed.data.runId);
  return runId.ok ? ok({ runId: runId.value, output: parsed.data.data }) : runId;
};

// ── MLflow: POST /api/3.0/mlflow/traces/search ───────────────────────────────

const MlflowSearchSchema = z.object({
  traces: z
    .array(
      z.object({
        trace_id: z.string(),
        state: z.string(),
        request_preview: z.string().optional(),
        trace_metadata: z.record(z.string(), z.string()).optional(),
      }),
    )
    .default([]),
});

export type MlflowFinding =
  | { readonly kind: "found"; readonly traceId: string; readonly state: string; readonly tokenUsage: string | null }
  | { readonly kind: "absent" };

/** The trace whose root span carries `runId` (MLflow previews the root's `ai.run.id`), if any. */
export const findMlflowTrace = (raw: unknown, runId: RunId): Result<MlflowFinding, SmokeError> => {
  const parsed = MlflowSearchSchema.safeParse(raw);
  if (!parsed.success) return err({ kind: "bad-response", source: "mlflow", issues: issuesOf(parsed.error) });
  const trace = parsed.data.traces.find((t) => t.request_preview?.includes(`"${runId}"`) === true);
  return ok(
    trace === undefined
      ? { kind: "absent" }
      : {
          kind: "found",
          traceId: trace.trace_id,
          state: trace.state,
          tokenUsage: trace.trace_metadata?.["mlflow.trace.tokenUsage"] ?? null,
        },
  );
};

// ── Application Insights: POST /v1/apps/:appId/query ─────────────────────────

/** The ApplicationId field of a connection string: the app the query API addresses. */
export const applicationIdOf = (connectionString: string): Result<AppId, SmokeError> => {
  const field = connectionString
    .split(";")
    .map((part) => part.split("="))
    .find(([key]) => key?.trim().toLowerCase() === "applicationid");
  const value = field?.slice(1).join("=").trim();
  return value === undefined || value === "" ? err({ kind: "no-application-id" }) : parseAppId(value);
};

/**
 * One query for everything one run should have left in Application Insights
 * since `since`: the spans of its trace (found through the root span's
 * `ai.run.id`, then joined on its `operation_Id`), its domain events, and the
 * DAG's metrics. Each row: [item, name, cloud_RoleName] (`kind` is a reserved
 * word in KQL).
 */
export const foundryRunQuery = (runId: RunId, expectation: Expectation, since: Date): string => {
  const from = `datetime(${since.toISOString()})`;
  return [
    `let root = dependencies | where timestamp >= ${from} | where tostring(customDimensions["ai.run.id"]) == "${runId}" | project operation_Id;`,
    "union",
    `  (union dependencies, requests | where timestamp >= ${from} | where operation_Id in (root) | project item = "span", name, cloud_RoleName),`,
    `  (customEvents | where timestamp >= ${from} | where tostring(customDimensions["runId"]) == "${runId}" | project item = "event", name, cloud_RoleName),`,
    `  (customMetrics | where timestamp >= ${from} | where tostring(customDimensions["dagId"]) == "${expectation.dagId}" | project item = "metric", name, cloud_RoleName)`,
    "| distinct item, name, cloud_RoleName",
  ].join("\n");
};

const QueryResponseSchema = z.object({
  tables: z.array(z.object({ rows: z.array(z.tuple([z.string(), z.string(), z.string()])) })).min(1),
});

export type FoundryFinding = {
  readonly spans: readonly string[];
  readonly events: readonly string[];
  readonly metrics: readonly string[];
  readonly roles: readonly string[];
};

const sortedUnique = (values: readonly string[]): readonly string[] => [...new Set(values)].sort();

export const summarizeFoundryRows = (raw: unknown): Result<FoundryFinding, SmokeError> => {
  const parsed = QueryResponseSchema.safeParse(raw);
  if (!parsed.success) return err({ kind: "bad-response", source: "appinsights", issues: issuesOf(parsed.error) });
  const rows = parsed.data.tables[0]!.rows;
  const names = (item: string) => sortedUnique(rows.filter(([i]) => i === item).map(([, name]) => name));
  return ok({
    spans: names("span"),
    events: names("event"),
    metrics: names("metric"),
    roles: sortedUnique(rows.map(([, , role]) => role)),
  });
};

/**
 * What a complete run is still missing in Foundry (`[]` when complete): its
 * root span, the LLM node's span, the expected event and metric — all under
 * the one expected role name.
 */
export const foundryMissing = (finding: FoundryFinding, expectation: Expectation): readonly string[] => {
  const lacking = (item: string, seen: readonly string[], name: string): readonly string[] =>
    seen.includes(name) ? [] : [`${item} ${name}`];
  return [
    ...lacking("span", finding.spans, `run:${expectation.dagId}`),
    ...lacking("span", finding.spans, `node:${expectation.llmNodeId}`),
    ...lacking("event", finding.events, expectation.event),
    ...lacking("metric", finding.metrics, expectation.metric),
    ...finding.roles.filter((r) => r !== expectation.role).map((r) => `role ${r} (expected only ${expectation.role})`),
  ];
};

// ── Polling ──────────────────────────────────────────────────────────────────

export type PollClock = {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
};

/**
 * Run `probe` every `intervalMs` until it reports nothing missing, or its own
 * `budgetMs` (counted from the first probe) runs out. A probe error ends the
 * poll at once: a malformed answer will not fix itself by waiting.
 */
export const until = async (
  what: string,
  budgetMs: number,
  intervalMs: number,
  clock: PollClock,
  probe: () => Promise<Result<readonly string[], SmokeError>>,
  onWait: (missing: readonly string[]) => void = () => {},
): Promise<Result<void, SmokeError>> => {
  const deadline = clock.now() + budgetMs;
  for (;;) {
    const missing = await probe();
    if (!missing.ok) return missing;
    if (missing.value.length === 0) return ok(undefined);
    if (clock.now() >= deadline) return err({ kind: "timeout", what, missing: missing.value });
    onWait(missing.value);
    await clock.sleep(intervalMs);
  }
};
