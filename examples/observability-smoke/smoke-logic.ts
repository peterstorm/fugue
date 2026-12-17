/**
 * The decisions of the observability smoke: parse the environment and what the
 * host, MLflow and Application Insights answer, decide whether one run arrived
 * complete, and poll until it has. No I/O of its own: `smoke.ts` does the
 * requests, and its top-level `exitWith` is the one place that prints an error
 * and exits; `until` takes its clock and sleep as parameters. Tested in
 * smoke-logic.test.ts.
 */

import { match } from "ts-pattern";
import { z } from "zod";
import { err, ok, type Result } from "@fuguejs/framework";

/** At least one. */
export type NonEmpty<T> = readonly [T, ...T[]];

// ── Errors ───────────────────────────────────────────────────────────────────

export type TraceBackend = "mlflow" | "foundry";
export type ResponseSource = "host" | "mlflow" | "appinsights";

/** Every way the smoke can fail, rendered to text once, at the edge (`renderSmokeError`). */
export type SmokeError =
  | { readonly kind: "usage"; readonly cause: SmokeError | null }
  | { readonly kind: "missing-env"; readonly name: string }
  | { readonly kind: "bad-id"; readonly raw: string }
  | { readonly kind: "bad-role"; readonly raw: string }
  | { readonly kind: "bad-since"; readonly raw: string }
  | { readonly kind: "bad-backends"; readonly issues: NonEmpty<string> }
  | { readonly kind: "bad-timeout"; readonly raw: string }
  | { readonly kind: "no-application-id" }
  | { readonly kind: "http"; readonly what: string; readonly status: number; readonly preview: string }
  | { readonly kind: "not-json"; readonly what: string; readonly preview: string }
  | { readonly kind: "az-exit"; readonly code: number; readonly stderr: string }
  | { readonly kind: "bad-response"; readonly source: ResponseSource; readonly issues: readonly string[] }
  | { readonly kind: "timeout"; readonly what: string; readonly missing: NonEmpty<string> };

const RESPONSE_NAMES: Readonly<Record<ResponseSource, string>> = {
  host: "run",
  mlflow: "MLflow search",
  appinsights: "Application Insights",
};

const preview = (raw: string, max: number): string => JSON.stringify(raw.slice(0, max));

export const renderSmokeError = (e: SmokeError): string =>
  match(e)
    .with({ kind: "usage" }, ({ cause }) =>
      `usage: bun smoke.ts run | verify <runId> <since-iso> | backends${cause === null ? "" : ` (${renderSmokeError(cause)})`}`)
    .with({ kind: "missing-env" }, ({ name }) => `${name} is required`)
    .with({ kind: "bad-id" }, ({ raw }) => `not a plain id: ${preview(raw, 40)}`)
    .with({ kind: "bad-role" }, ({ raw }) => `not a role name: ${preview(raw, 40)}`)
    .with({ kind: "bad-since" }, ({ raw }) => `<since-iso> is not a date: ${preview(raw, 40)}`)
    .with({ kind: "bad-backends" }, ({ issues }) => `OBSERVABILITY_TRACE_BACKENDS: ${issues.join("; ")}`)
    .with({ kind: "bad-timeout" }, ({ raw }) =>
      `SMOKE_VERIFY_TIMEOUT_S must be a positive whole number of seconds, got ${preview(raw, 20)}`)
    .with({ kind: "no-application-id" }, () => "the connection string has no ApplicationId")
    .with({ kind: "http" }, ({ what, status, preview: body }) => `${what} → HTTP ${status}: ${body}`)
    .with({ kind: "not-json" }, ({ what, preview: body }) => `${what} → not JSON: ${body}`)
    .with({ kind: "az-exit" }, ({ code, stderr }) => `az rest (Application Insights query) exited ${code}: ${stderr}`)
    .with({ kind: "bad-response" }, ({ source, issues }) =>
      `unexpected ${RESPONSE_NAMES[source]} response: ${issues.join("; ")}`)
    .with({ kind: "timeout" }, ({ what, missing }) => `${what}: still missing after the timeout — ${missing.join(", ")}`)
    .exhaustive();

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
/** The role name (`cloud_RoleName`) every row must carry: trimmed, non-blank. */
export type ServiceRole = string & { readonly [roleBrand]: "ServiceRole" };

const QUERY_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const parseQueryId = (raw: string): Result<QueryId, SmokeError> =>
  QUERY_ID.test(raw) ? ok(raw as QueryId) : err({ kind: "bad-id", raw });

/**
 * The one place a query-id brand is minted: every id kind shares the
 * `QueryId` grammar, so each is its parse plus the brand. An id kind that
 * needs a stricter rule gets its own parser instead of this helper.
 */
const queryIdOfKind =
  <B extends QueryId>() =>
  (raw: string): Result<B, SmokeError> =>
    parseQueryId(raw) as Result<B, SmokeError>;

export const parseRunId = queryIdOfKind<RunId>();
export const parseDagId = queryIdOfKind<DagId>();
const parseAppId = queryIdOfKind<AppId>();

const parseServiceRole = (raw: string): Result<ServiceRole, SmokeError> => {
  const role = raw.trim();
  return role === "" ? err({ kind: "bad-role", raw }) : ok(role as ServiceRole);
};

// ── Settings ─────────────────────────────────────────────────────────────────

const BACKENDS: readonly TraceBackend[] = ["mlflow", "foundry"];
const isBackend = (raw: string): raw is TraceBackend => (BACKENDS as readonly string[]).includes(raw);

/**
 * The backends to check: comma-separated and trimmed like the host's
 * OBSERVABILITY_TRACE_BACKENDS, with no blank, unknown or repeated entry.
 * Unlike the host, which reads an empty value as tracing off, an empty value
 * is refused here: verifying no backend would pass vacuously.
 */
export const parseBackends = (raw: string): Result<NonEmpty<TraceBackend>, SmokeError> => {
  // `split` always yields a first entry; the default only satisfies the type.
  const [first = "", ...rest] = raw.split(",").map((e) => e.trim());
  const entries = [first, ...rest];
  const entryOf = (entry: string, i: number): Result<TraceBackend, string> => {
    if (entry === "") return err(`entry ${i + 1} is blank`);
    if (!isBackend(entry)) return err(`unknown backend ${preview(entry, 40)} (expected mlflow or foundry)`);
    return entries.indexOf(entry) === i ? ok(entry) : err(`${entry} is listed twice`);
  };
  const head = entryOf(first, 0);
  const tail = rest.map((entry, i) => entryOf(entry, i + 1));
  const tailIssues = tail.flatMap((r) => (r.ok ? [] : [r.error]));
  if (!head.ok) return err({ kind: "bad-backends", issues: [head.error, ...tailIssues] });
  const [firstIssue, ...moreIssues] = tailIssues;
  if (firstIssue !== undefined) return err({ kind: "bad-backends", issues: [firstIssue, ...moreIssues] });
  return ok([head.value, ...tail.flatMap((r) => (r.ok ? [r.value] : []))]);
};

/** The normalized backend list `run.sh` reads (`bun smoke.ts backends`): space-separated, in the order given. */
export const backendsLine = (raw: string): Result<string, SmokeError> => {
  const backends = parseBackends(raw);
  return backends.ok ? ok(backends.value.join(" ")) : backends;
};

/** A verify budget in seconds: a positive whole number. */
export const parseTimeoutSeconds = (raw: string): Result<number, SmokeError> => {
  const trimmed = raw.trim();
  return /^[1-9][0-9]*$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))
    ? ok(Number(trimmed))
    : err({ kind: "bad-timeout", raw });
};

/** When the run started: an ISO date the queries bound every table by. */
export const parseSince = (raw: string): Result<Date, SmokeError> => {
  const since = new Date(raw.trim());
  return raw.trim() === "" || Number.isNaN(since.getTime()) ? err({ kind: "bad-since", raw }) : ok(since);
};

/** One backend to verify, with only the settings it needs. */
export type VerifyTarget =
  | { readonly kind: "mlflow"; readonly uri: string; readonly experimentId: string }
  | { readonly kind: "foundry"; readonly appId: AppId };

/** Everything `verify` acts on, parsed from its arguments and environment. */
export type VerifySettings = {
  readonly runId: RunId;
  readonly since: Date;
  /** Each backend's own polling budget. */
  readonly budgetMs: number;
  readonly targets: NonEmpty<VerifyTarget>;
};

type Env = Readonly<Record<string, string | undefined>>;

const requiredEnv = (env: Env, name: string): Result<string, SmokeError> => {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? err({ kind: "missing-env", name }) : ok(value);
};

const targetOf = (backend: TraceBackend, env: Env): Result<VerifyTarget, SmokeError> =>
  match(backend)
    .with("mlflow", (): Result<VerifyTarget, SmokeError> => {
      const uri = requiredEnv(env, "MLFLOW_TRACKING_URI");
      if (!uri.ok) return uri;
      const experimentId = env.MLFLOW_EXPERIMENT_ID?.trim();
      return ok({
        kind: "mlflow",
        uri: uri.value.replace(/\/+$/, ""),
        experimentId: experimentId === undefined || experimentId === "" ? "0" : experimentId,
      });
    })
    .with("foundry", (): Result<VerifyTarget, SmokeError> => {
      const connection = requiredEnv(env, "APPLICATIONINSIGHTS_CONNECTION_STRING");
      if (!connection.ok) return connection;
      const appId = applicationIdOf(connection.value);
      return appId.ok ? ok({ kind: "foundry", appId: appId.value }) : appId;
    })
    .exhaustive();

/**
 * `verify <runId> <since-iso>` and its environment, parsed once: which
 * backends (OBSERVABILITY_TRACE_BACKENDS, default both), each with the
 * settings it needs, and the per-backend budget (SMOKE_VERIFY_TIMEOUT_S,
 * default 420 seconds). A bad argument is a usage error carrying why.
 */
export const verifySettingsOf = (env: Env, args: readonly string[]): Result<VerifySettings, SmokeError> => {
  const runId = parseRunId(args[0] ?? "");
  if (!runId.ok) return err({ kind: "usage", cause: runId.error });
  const since = parseSince(args[1] ?? "");
  if (!since.ok) return err({ kind: "usage", cause: since.error });
  const backends = parseBackends(env.OBSERVABILITY_TRACE_BACKENDS ?? "mlflow,foundry");
  if (!backends.ok) return backends;
  const timeout = parseTimeoutSeconds(env.SMOKE_VERIFY_TIMEOUT_S ?? "420");
  if (!timeout.ok) return timeout;

  const [firstBackend, ...moreBackends] = backends.value;
  const first = targetOf(firstBackend, env);
  if (!first.ok) return first;
  const more: VerifyTarget[] = [];
  for (const backend of moreBackends) {
    const target = targetOf(backend, env);
    if (!target.ok) return target;
    more.push(target.value);
  }
  return ok({ runId: runId.value, since: since.value, budgetMs: timeout.value * 1000, targets: [first.value, ...more] });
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

// ── Poll progress ────────────────────────────────────────────────────────────

/** Where one backend's check stands: complete, or what has not arrived yet (at least one thing). */
export type Progress = { readonly kind: "complete" } | { readonly kind: "missing"; readonly missing: NonEmpty<string> };

export const progressOf = (missing: readonly string[]): Progress => {
  const [first, ...rest] = missing;
  return first === undefined ? { kind: "complete" } : { kind: "missing", missing: [first, ...rest] };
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

/**
 * The trace whose root span carries `runId` (MLflow previews the root's
 * `ai.run.id`), if any. The id is matched with its quotes, so a longer id
 * that merely contains it is not this run.
 */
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

/**
 * Whether MLflow holds the run complete: its trace, finished OK, with the LLM
 * call's token usage. Anything less is still missing, so the poll goes on.
 */
export const mlflowProgress = (finding: MlflowFinding): Progress =>
  match(finding)
    .with({ kind: "absent" }, () => progressOf(["the run's trace"]))
    .with({ kind: "found" }, ({ state, tokenUsage }) =>
      progressOf([
        ...(state === "OK" ? [] : [`the trace in state OK (it is ${state})`]),
        ...(tokenUsage === null ? ["token usage on the trace"] : []),
      ]))
    .exhaustive();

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
 *
 * The metric arm is DAG-scoped, not run-scoped: fugue's metrics carry `dagId`
 * (and `nodeId`) as dimensions, no run id. Another run of the same DAG after
 * `since`, from another host on a shared resource, can satisfy it.
 */
export const foundryRunQuery = (runId: RunId, dagId: DagId, since: Date): string => {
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

/** How long one backend's check may poll, and how often. */
export type PollPlan = { readonly budgetMs: number; readonly intervalMs: number };

/**
 * Run `probe` every `plan.intervalMs` until it reports complete, or the
 * plan's budget (counted from the first probe) runs out. A probe error ends
 * the poll at once: a malformed answer will not fix itself by waiting.
 */
export const until = async (
  what: string,
  plan: PollPlan,
  clock: PollClock,
  probe: () => Promise<Result<Progress, SmokeError>>,
  onWait: (missing: NonEmpty<string>) => void = () => {},
): Promise<Result<void, SmokeError>> => {
  const deadline = clock.now() + plan.budgetMs;
  for (;;) {
    const progress = await probe();
    if (!progress.ok) return progress;
    if (progress.value.kind === "complete") return ok(undefined);
    if (clock.now() >= deadline) return err({ kind: "timeout", what, missing: progress.value.missing });
    onWait(progress.value.missing);
    await clock.sleep(plan.intervalMs);
  }
};
