// fugue describe — import a DAG file and emit a structured summary as JSON,
// through the shared `buildDescribedDag` so it matches what
// `GET /dags/:id/manifest` returns. Absent fields come back as `null`, never
// omitted, so LLM tooling branches only on the value.

import { formatFrameworkError } from "../types/errors.js";
import type { FrameworkError } from "../types/errors.js";
import { buildDescribedDag } from "../describe/index.js";
import type { DescribeWarningSink } from "../describe/build-described-dag.js";
import { importDagFile } from "./lint.js";
import type { DescribeResult, LintError } from "./types.js";

/**
 * Parse the registration's untyped `meta` record, degrading missing/mis-typed
 * values to the manifest endpoint's defaults — never throws.
 */
export const parseRegistrationMeta = (
  raw: unknown,
): { readonly description: string; readonly version: string } => {
  const meta =
    raw !== null && typeof raw === "object" ? (raw as { description?: unknown; version?: unknown }) : {};
  return {
    description: typeof meta.description === "string" ? meta.description : "",
    version: typeof meta.version === "string" ? meta.version : "0.0.0",
  };
};

const formatSchemaWarning = (
  where: Parameters<DescribeWarningSink["onSchemaSerializationError"]>[0],
  e: unknown,
): string => {
  const target =
    where.field === "outputSchema"
      ? `outputSchema (node '${where.nodeId}')`
      : "inputSchema";
  const msg = e instanceof Error ? e.message : String(e);
  return `${target}: ${msg}`;
};

const describeFailure = (path: string, error: FrameworkError): DescribeResult => {
  const lintError: LintError = {
    kind: "describe-failed",
    message: `Failed to assemble describe payload: ${formatFrameworkError(error)}`,
    detail: error,
  };
  return { ok: false, path, errors: [lintError] };
};

// Non-fatal schema serialization failures go to stderr (keeping stdout pure
// JSON) and onto the result's `warnings`; the affected schema ships as `null`.
const reportSchemaWarnings = (warnings: readonly string[]): void => {
  for (const warning of warnings) {
    process.stderr.write(`[fugue describe] ${warning}\n`);
  }
};

/**
 * Describe a DAG file. Failures carry `importDagFile`'s `LintError` shapes
 * (plus `describe-failed`); lint-only analyzer checks are not re-run.
 */
export const runDescribe = async (path: string): Promise<DescribeResult> => {
  const imported = await importDagFile(path);
  if (!imported.ok) {
    return { ok: false, path: imported.path, errors: imported.errors };
  }

  const registration = imported.defaultExport;
  const dag = imported.dag;

  const route =
    typeof registration.route === "string"
      ? registration.route
      : `/dags/${dag.id}/run`;

  const { description, version } = parseRegistrationMeta(registration.meta);

  const schemaWarnings: string[] = [];
  const built = buildDescribedDag({
    dag,
    inputSchema: registration.inputSchema,
    route,
    description,
    version,
    warningSink: {
      onSchemaSerializationError: (where, e) => {
        schemaWarnings.push(formatSchemaWarning(where, e));
      },
    },
  });

  // Reported on the failure arm too: they are diagnostics about the same file.
  reportSchemaWarnings(schemaWarnings);
  if (!built.ok) return describeFailure(imported.path, built.error);
  return { ok: true, path: imported.path, dag: built.value, warnings: schemaWarnings };
};
