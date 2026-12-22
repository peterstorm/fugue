// fugue lint — import a DAG file and return a structured result; the bin entry
// does the I/O. Two halves: the import surfaces what `defineDag` validated at
// load time as a `DagDefinitionError`, then `analyzeDag` runs the schema-aware
// checks `defineDag` does not (fan-in key and edge schema mismatches are errors,
// shape hints are advisories). A lint-green file proves buildability and fan-in
// soundness, and that no edge is known to carry a value its consumer refuses.

import { pathToFileURL } from "node:url";
import { DagDefinitionError } from "../executor/define-dag.js";
import type { z } from "zod";
import type { DagDef } from "../types/dag.js";
import { analyzeDag } from "./lint-checks.js";
import { resolveRoot } from "./paths.js";
import type { Result } from "../types/result.js";
import type { LintError, LintResult } from "./types.js";

/**
 * Result of importing a DAG file — the single import seam for `runLint` and
 * `runDescribe`, because of a Bun hazard: re-importing a module whose first
 * evaluation threw can return a record whose default binding is in TDZ,
 * surfacing a ReferenceError instead of the original error. Re-importing a
 * successfully evaluated module is a harmless cache hit.
 */
type ImportedDagFile =
  | {
      readonly ok: true;
      readonly path: string;
      /** The registration record (route/meta/inputSchema live here, untyped). */
      readonly defaultExport: Record<string, unknown>;
      readonly dag: DagDef;
    }
  | {
      readonly ok: false;
      readonly path: string;
      readonly errors: readonly LintError[];
    };

const importFailure = (path: string, error: LintError): ImportedDagFile => ({
  ok: false,
  path,
  errors: [error],
});

type DefaultExportRead = Result<unknown, LintError>;

// A throwing module is either a `defineDag` rejection (carries a machine-readable
// detail) or a generic import failure.
const lintErrorFromImportThrow = (e: unknown): LintError => {
  if (e instanceof DagDefinitionError) {
    return {
      kind: "dag-definition-error",
      dagId: e.dagId,
      message: e.message,
      detail: e.detail,
    };
  }
  return {
    kind: "import-failed",
    message: e instanceof Error ? e.message : String(e),
    stack: e instanceof Error ? e.stack : undefined,
  };
};

const readDefaultExport = async (moduleUrl: string): Promise<DefaultExportRead> => {
  try {
    const mod: unknown = await import(moduleUrl);
    // Property access stays inside the try: on re-import of a module that
    // threw, `default` can be in TDZ.
    return { ok: true, value: (mod as Record<string, unknown>)?.default };
  } catch (e) {
    return { ok: false, error: lintErrorFromImportThrow(e) };
  }
};

/**
 * Import a DAG module file and extract its default export, capturing every
 * failure (definition error, import error, shape mismatch) as a `LintError`.
 * Meant for one file per process: Bun caches a failed evaluation by path.
 */
export const importDagFile = async (path: string): Promise<ImportedDagFile> => {
  const absolute = resolveRoot(path, process.cwd());
  const moduleUrl = pathToFileURL(absolute).href;

  const read = await readDefaultExport(moduleUrl);
  if (!read.ok) return importFailure(absolute, read.error);
  const defaultExport = read.value;

  if (defaultExport === undefined || defaultExport === null) {
    return importFailure(absolute, {
      kind: "no-default-export",
      message: `Module at ${absolute} has no default export. Export a DagRegistration as default.`,
    });
  }

  // Only `.dag` presence is checked; deep validation is `@fuguejs/host`'s contract.
  const dagField = (defaultExport as Record<string, unknown>)?.dag;
  if (dagField === undefined || dagField === null || typeof dagField !== "object") {
    return importFailure(absolute, {
      kind: "missing-dag-field",
      message: `Default export does not have a 'dag' field. Expected a DagRegistration shape: { dag: defineDag(...), inputSchema, ... }`,
    });
  }

  return {
    ok: true,
    path: absolute,
    defaultExport: defaultExport as Record<string, unknown>,
    dag: dagField as DagDef,
  };
};

/** The registration's request schema, when it is one; `@fuguejs/host` owns refusing anything else. */
const requestSchemaOf = ({ inputSchema }: Readonly<Record<string, unknown>>): z.ZodType | undefined =>
  typeof inputSchema === "object" && inputSchema !== null && "_zod" in inputSchema
    ? (inputSchema as z.ZodType)
    : undefined;

/** Run lint against a DAG file path, reporting every error at once. */
export const runLint = async (path: string): Promise<LintResult> => {
  const imported = await importDagFile(path);
  if (!imported.ok) {
    return { ok: false, path: imported.path, errors: imported.errors, advisories: [] };
  }

  // A crashed analyzer must not silently pass lint (a real fan-in mismatch
  // could hide behind it): it becomes an `analyzer-failed` error.
  let analysis: ReturnType<typeof analyzeDag>;
  try {
    analysis = analyzeDag(imported.dag, requestSchemaOf(imported.defaultExport));
  } catch (e) {
    return {
      ok: false,
      path: imported.path,
      errors: [
        {
          kind: "analyzer-failed",
          message: `Structural lint analyzer threw: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
      advisories: [],
    };
  }

  const { errors, advisories, edgeSchemas } = analysis;
  if (errors.length > 0) {
    return { ok: false, path: imported.path, errors, advisories };
  }
  return { ok: true, path: imported.path, advisories, edgeSchemas };
};
