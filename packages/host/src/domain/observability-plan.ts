/**
 * Observability Plan — the pure config → decision core of where the host sends
 * its traces and domain events.
 *
 * Tracing is OFF unless OBSERVABILITY_TRACE_BACKENDS names a backend: the host
 * then runs with the no-op tracer and observer. The list is comma-separated,
 * order-preserving, and takes `mlflow`, `foundry`, or both: with both, every
 * span goes to each backend (the framework fans out with per-backend fault
 * isolation), so MLflow keeps working alongside Azure AI Foundry.
 *
 * A selected backend must be complete, or the boot is refused naming every
 * offending key (never its value):
 *   - `mlflow`  ⟸ MLFLOW_TRACKING_URI, an http(s) URL; MLFLOW_EXPERIMENT_ID
 *     defaults to `0`, MLflow's default experiment;
 *   - `foundry` ⟸ APPLICATIONINSIGHTS_CONNECTION_STRING carrying an
 *     InstrumentationKey. It is required under AZURE_AUTH_MODE=entra-id too:
 *     the credential governs auth, the connection string still names the
 *     ingestion endpoint.
 * A backend's setting (MLFLOW_TRACKING_URI, MLFLOW_EXPERIMENT_ID,
 * APPLICATIONINSIGHTS_CONNECTION_STRING) present while that backend is not
 * selected is not an error, but the plan lists it so the shell can warn that
 * it is ignored; so is OTEL_EXPORTER_OTLP_ENDPOINT, which is no host setting at
 * all (ADR-0115). AZURE_AUTH_MODE has a default, so its presence is not known.
 * Values are stored trimmed: what was checked is what reaches the exporter.
 *
 * TRACE_SAMPLE_RATIO is the share of successful, retry-free traces kept (traces
 * with an error or a retry are always kept). TRACE_CONTENT decides what span
 * events may carry of prompts, outputs and node data: `redacted` (the default,
 * nothing), `pii-scrubbed` (the built-in scrubber), or `full`.
 *
 * This module only DECIDES; `adapters/observability.ts` builds the exporters,
 * the sink and the observer from the plan.
 */

import { asNonEmptyString, err, nonEmptyString, ok, type NonEmptyString, type Result } from "@fuguejs/framework";

/** The host keys this plan reads. */
export type ObservabilitySetting =
  | "OBSERVABILITY_TRACE_BACKENDS"
  | "MLFLOW_TRACKING_URI"
  | "MLFLOW_EXPERIMENT_ID"
  | "APPLICATIONINSIGHTS_CONNECTION_STRING"
  | "AZURE_AUTH_MODE"
  | "TRACE_SAMPLE_RATIO"
  | "TRACE_CONTENT"
  | "OTEL_EXPORTER_OTLP_ENDPOINT";

export const FOUNDRY_AUTH_MODES = ["connection-string", "entra-id"] as const;
export type FoundryAuthMode = (typeof FOUNDRY_AUTH_MODES)[number];

export const TRACE_CONTENT_MODES = ["redacted", "pii-scrubbed", "full"] as const;
/** What span events may carry of prompts, outputs and node data. */
export type TraceContent = (typeof TRACE_CONTENT_MODES)[number];

/** The parsed host fields the plan is decided from. */
export type ObservabilitySettings = Readonly<{
  OBSERVABILITY_TRACE_BACKENDS?: string | undefined;
  MLFLOW_TRACKING_URI?: string | undefined;
  MLFLOW_EXPERIMENT_ID?: string | undefined;
  APPLICATIONINSIGHTS_CONNECTION_STRING?: string | undefined;
  AZURE_AUTH_MODE: FoundryAuthMode;
  TRACE_SAMPLE_RATIO: number;
  TRACE_CONTENT: TraceContent;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string | undefined;
}>;

declare const sampleRatioBrand: unique symbol;
/** A share in [0, 1], minted only by {@link observabilityPlanOf}. */
export type SampleRatio = number & { readonly [sampleRatioBrand]: "SampleRatio" };

export const TRACE_BACKENDS = ["mlflow", "foundry"] as const;
export type TraceBackend = (typeof TRACE_BACKENDS)[number];

declare const trackingUriBrand: unique symbol;
/** An MLflow tracking URI checked to be http(s), minted only by {@link observabilityPlanOf}. */
export type TrackingUri = NonEmptyString & { readonly [trackingUriBrand]: "TrackingUri" };

declare const connectionStringBrand: unique symbol;
/** An Application Insights connection string checked to carry an InstrumentationKey, minted only by {@link observabilityPlanOf}. SECRET. */
export type AppInsightsConnectionString = NonEmptyString & { readonly [connectionStringBrand]: "AppInsightsConnectionString" };

/** One place spans go, complete with what it needs to connect. */
export type TraceTarget =
  | Readonly<{ kind: "mlflow"; trackingUri: TrackingUri; experimentId: NonEmptyString }>
  | Readonly<{ kind: "foundry"; connectionString: AppInsightsConnectionString; auth: FoundryAuthMode }>;

/**
 * A setting present but without effect, and why: its backend is not selected,
 * or it is no host setting at all.
 */
export type IgnoredSetting = Readonly<{
  setting: ObservabilitySetting;
  reason: "backend-not-selected" | "not-a-host-setting";
}>;

export type ObservabilityPlan =
  | Readonly<{ kind: "off"; ignored: readonly IgnoredSetting[] }>
  | Readonly<{
      kind: "exporting";
      /** Non-empty, in the order OBSERVABILITY_TRACE_BACKENDS names them, one per backend. */
      targets: readonly [TraceTarget, ...TraceTarget[]];
      sampleRatio: SampleRatio;
      content: TraceContent;
      ignored: readonly IgnoredSetting[];
    }>;

/** Why a plan cannot be made, at the key the operator must fix. Never echoes a value. */
export type ObservabilityIssue = Readonly<{ field: ObservabilitySetting; message: string }>;

const BACKENDS_FIELD = "OBSERVABILITY_TRACE_BACKENDS";
const EXPECTED_BACKENDS = "expected a comma-separated list of mlflow and/or foundry";

const isTraceBackend = (token: string): token is TraceBackend =>
  (TRACE_BACKENDS as readonly string[]).includes(token);

/** A setting's trimmed value, or `undefined` when it is absent or blank. */
const nonBlank = (raw: string | undefined): NonEmptyString | undefined =>
  raw === undefined ? undefined : asNonEmptyString(raw.trim());

/**
 * The backends OBSERVABILITY_TRACE_BACKENDS names, in order: `[]` when it is
 * absent or blank; refused when any entry is blank, unknown or repeated.
 */
export const parseTraceBackends = (
  raw: string | undefined,
): Result<readonly TraceBackend[], readonly [ObservabilityIssue, ...ObservabilityIssue[]]> => {
  if (raw === undefined || nonBlank(raw) === undefined) return ok([]);
  const issues: ObservabilityIssue[] = [];
  const backends: TraceBackend[] = [];
  raw.split(",").forEach((entry, index) => {
    const token = entry.trim();
    const position = `entry ${index + 1}`;
    if (token === "") {
      issues.push({ field: BACKENDS_FIELD, message: `${BACKENDS_FIELD} ${position} is blank; ${EXPECTED_BACKENDS}` });
    } else if (!isTraceBackend(token)) {
      issues.push({ field: BACKENDS_FIELD, message: `${BACKENDS_FIELD} ${position} is not a trace backend; ${EXPECTED_BACKENDS}` });
    } else if (backends.includes(token)) {
      issues.push({ field: BACKENDS_FIELD, message: `${BACKENDS_FIELD} ${position} repeats ${token}; name each backend once` });
    } else {
      backends.push(token);
    }
  });
  const [first, ...rest] = issues;
  return first === undefined ? ok(backends) : err([first, ...rest]);
};

const isHttpUrl = (raw: string): boolean => {
  try {
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

/** Whether `raw` names a non-empty InstrumentationKey, the one field every connection string needs. */
const hasInstrumentationKey = (raw: string): boolean =>
  raw.split(";").some((part) => {
    const [key, ...value] = part.split("=");
    return key?.trim().toLowerCase() === "instrumentationkey" && value.join("=").trim() !== "";
  });

type TargetResult = Result<TraceTarget, ObservabilityIssue>;

/** MLflow's default experiment. */
const DEFAULT_EXPERIMENT_ID = nonEmptyString("0");

const mlflowTarget = (s: ObservabilitySettings): TargetResult => {
  const uri = nonBlank(s.MLFLOW_TRACKING_URI);
  if (uri === undefined) {
    return err({
      field: "MLFLOW_TRACKING_URI",
      message: "OBSERVABILITY_TRACE_BACKENDS selects mlflow but MLFLOW_TRACKING_URI is not set",
    });
  }
  if (!isHttpUrl(uri)) {
    return err({ field: "MLFLOW_TRACKING_URI", message: "MLFLOW_TRACKING_URI must be an http(s) URL" });
  }
  return ok({
    kind: "mlflow",
    trackingUri: uri as TrackingUri,
    experimentId: nonBlank(s.MLFLOW_EXPERIMENT_ID) ?? DEFAULT_EXPERIMENT_ID,
  });
};

const foundryTarget = (s: ObservabilitySettings): TargetResult => {
  const connectionString = nonBlank(s.APPLICATIONINSIGHTS_CONNECTION_STRING);
  if (connectionString === undefined) {
    return err({
      field: "APPLICATIONINSIGHTS_CONNECTION_STRING",
      message:
        "OBSERVABILITY_TRACE_BACKENDS selects foundry but APPLICATIONINSIGHTS_CONNECTION_STRING is not set " +
        "(required under both AZURE_AUTH_MODE values: it names the ingestion endpoint)",
    });
  }
  if (!hasInstrumentationKey(connectionString)) {
    return err({
      field: "APPLICATIONINSIGHTS_CONNECTION_STRING",
      message: "APPLICATIONINSIGHTS_CONNECTION_STRING has no InstrumentationKey; copy it whole from the resource's Overview page",
    });
  }
  return ok({ kind: "foundry", connectionString: connectionString as AppInsightsConnectionString, auth: s.AZURE_AUTH_MODE });
};

const targetOf = (backend: TraceBackend, s: ObservabilitySettings): TargetResult =>
  backend === "mlflow" ? mlflowTarget(s) : foundryTarget(s);

const unselected = (setting: ObservabilitySetting): IgnoredSetting => ({ setting, reason: "backend-not-selected" });

/** The settings present without effect: a backend's settings while it is not selected, and the retired OTLP endpoint. */
const ignoredSettings = (s: ObservabilitySettings, selected: readonly TraceBackend[]): readonly IgnoredSetting[] => [
  ...(!selected.includes("mlflow") && nonBlank(s.MLFLOW_TRACKING_URI) !== undefined ? [unselected("MLFLOW_TRACKING_URI")] : []),
  ...(!selected.includes("mlflow") && nonBlank(s.MLFLOW_EXPERIMENT_ID) !== undefined ? [unselected("MLFLOW_EXPERIMENT_ID")] : []),
  ...(!selected.includes("foundry") && nonBlank(s.APPLICATIONINSIGHTS_CONNECTION_STRING) !== undefined
    ? [unselected("APPLICATIONINSIGHTS_CONNECTION_STRING")]
    : []),
  ...(nonBlank(s.OTEL_EXPORTER_OTLP_ENDPOINT) !== undefined
    ? [{ setting: "OTEL_EXPORTER_OTLP_ENDPOINT", reason: "not-a-host-setting" } as const]
    : []),
];

/**
 * Decide the plan, or every reason none can be made. Total and pure. The
 * sample ratio and content mode arrive already parsed (`TRACE_SAMPLE_RATIO` is
 * bounded by the schema); the ratio's bound is re-checked here so a hand-built
 * settings object cannot mint an out-of-range {@link SampleRatio}.
 */
export const observabilityPlanOf = (
  s: ObservabilitySettings,
): Result<ObservabilityPlan, readonly [ObservabilityIssue, ...ObservabilityIssue[]]> => {
  const selected = parseTraceBackends(s.OBSERVABILITY_TRACE_BACKENDS);
  if (!selected.ok) return selected;
  const ignored = ignoredSettings(s, selected.value);
  if (selected.value.length === 0) return ok({ kind: "off", ignored });

  const ratio = s.TRACE_SAMPLE_RATIO;
  const ratioIssues: ObservabilityIssue[] =
    Number.isFinite(ratio) && ratio >= 0 && ratio <= 1
      ? []
      : [{ field: "TRACE_SAMPLE_RATIO", message: "TRACE_SAMPLE_RATIO must be a number from 0 to 1" }];

  const targets: TraceTarget[] = [];
  const issues: ObservabilityIssue[] = [];
  for (const backend of selected.value) {
    const target = targetOf(backend, s);
    if (target.ok) targets.push(target.value);
    else issues.push(target.error);
  }
  issues.push(...ratioIssues);
  const [firstIssue, ...moreIssues] = issues;
  if (firstIssue !== undefined) return err([firstIssue, ...moreIssues]);
  // No issue means every selected backend, and there is at least one, became a
  // target. Were that ever broken, refusing beats quietly turning tracing off.
  const [firstTarget, ...moreTargets] = targets;
  if (firstTarget === undefined) {
    return err([{ field: BACKENDS_FIELD, message: "no backend could be planned from OBSERVABILITY_TRACE_BACKENDS (an internal fault)" }]);
  }

  return ok({
    kind: "exporting",
    targets: [firstTarget, ...moreTargets],
    sampleRatio: ratio as SampleRatio,
    content: s.TRACE_CONTENT,
    ignored,
  });
};
