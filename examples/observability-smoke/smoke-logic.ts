/**
 * Pure logic of the observability smoke: parse what the host, MLflow and
 * Application Insights answer, and decide whether one run arrived complete.
 * No I/O — `smoke.ts` does the requests. Tested in smoke-logic.test.ts.
 */

import { z } from "zod";

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = (error: string): Result<never> => ({ ok: false, error });

const issuesOf = (error: z.ZodError): string => error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

// ── Identifiers safe to place in a query ─────────────────────────────────────

declare const queryIdBrand: unique symbol;
/** An id made only of letters, digits, `-` and `_`: safe inside a KQL string literal. */
export type QueryId = string & { readonly [queryIdBrand]: "QueryId" };

export const parseQueryId = (raw: string): Result<QueryId> =>
  /^[A-Za-z0-9_-]{1,128}$/.test(raw) ? ok(raw as QueryId) : err(`not a plain id: ${JSON.stringify(raw.slice(0, 40))}`);

// ── The host's answer to POST /dags/:id/run ──────────────────────────────────

const RunResponseSchema = z.object({ ok: z.literal(true), runId: z.string(), data: z.unknown() });

export const parseRunResponse = (raw: unknown): Result<{ runId: QueryId; output: unknown }> => {
  const parsed = RunResponseSchema.safeParse(raw);
  if (!parsed.success) return err(`unexpected run response: ${issuesOf(parsed.error)}`);
  const runId = parseQueryId(parsed.data.runId);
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
export const findMlflowTrace = (raw: unknown, runId: QueryId): Result<MlflowFinding> => {
  const parsed = MlflowSearchSchema.safeParse(raw);
  if (!parsed.success) return err(`unexpected MLflow search response: ${issuesOf(parsed.error)}`);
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
export const applicationIdOf = (connectionString: string): Result<QueryId> => {
  const field = connectionString
    .split(";")
    .map((part) => part.split("="))
    .find(([key]) => key?.trim().toLowerCase() === "applicationid");
  const value = field?.slice(1).join("=").trim();
  return value === undefined || value === "" ? err("the connection string has no ApplicationId") : parseQueryId(value);
};

/**
 * One query for everything one run should have left in Application Insights
 * since `since`: the spans of its trace (found through the root span's
 * `ai.run.id`), its domain events, and the DAG's metrics. Each row:
 * [item, name, cloud_RoleName] (`kind` is a reserved word in KQL).
 */
export const foundryRunQuery = (runId: QueryId, dagId: QueryId, since: Date): string => {
  const from = `datetime(${since.toISOString()})`;
  return [
    `let root = dependencies | where timestamp >= ${from} | where tostring(customDimensions["ai.run.id"]) == "${runId}" | project operation_Id;`,
    "union",
    `  (union dependencies, requests | where timestamp >= ${from} | where operation_Id in (root) | project item = "span", name, cloud_RoleName),`,
    `  (customEvents | where timestamp >= ${from} | where tostring(customDimensions["runId"]) == "${runId}" | project item = "event", name, cloud_RoleName),`,
    `  (customMetrics | where timestamp >= ${from} | where tostring(customDimensions["dagId"]) == "${dagId}" | project item = "metric", name, cloud_RoleName)`,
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

export const summarizeFoundryRows = (raw: unknown): Result<FoundryFinding> => {
  const parsed = QueryResponseSchema.safeParse(raw);
  if (!parsed.success) return err(`unexpected Application Insights response: ${issuesOf(parsed.error)}`);
  const rows = parsed.data.tables[0]!.rows;
  const names = (kind: string) => sortedUnique(rows.filter(([k]) => k === kind).map(([, name]) => name));
  return ok({
    spans: names("span"),
    events: names("event"),
    metrics: names("metric"),
    roles: sortedUnique(rows.map(([, , role]) => role)),
  });
};

/**
 * What a complete run is still missing in Foundry (`[]` when complete): its
 * root span, the LLM node's span, the run summary event, the run latency
 * metric — all under the one expected role name.
 */
export const foundryMissing = (finding: FoundryFinding, dagId: QueryId, role: string): readonly string[] => [
  ...(finding.spans.includes(`run:${dagId}`) ? [] : [`span run:${dagId}`]),
  ...(finding.spans.includes("node:classify") ? [] : ["span node:classify"]),
  ...(finding.events.includes("fugue.run.summary") ? [] : ["event fugue.run.summary"]),
  ...(finding.metrics.includes("fugue.run.latency_ms") ? [] : ["metric fugue.run.latency_ms"]),
  ...finding.roles.filter((r) => r !== role).map((r) => `role ${r} (expected only ${role})`),
];
