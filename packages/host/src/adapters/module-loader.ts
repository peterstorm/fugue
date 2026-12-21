/**
 * Discovers DAG modules, imports them with per-SHA cache-busting and validates
 * each default export. Every failure is a `Result.err`; the loader never throws.
 *
 * @satisfies FR-004 — invalid DAGs are not registered
 * @satisfies NFR-010 — a failing DAG import does not affect other DAGs
 */

import { readdir, readFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { ok, err, computePromptHash, probeErrorCode, safeErrorMessage } from "@fuguejs/framework";
import type { Result, DagId, GitSha } from "@fuguejs/framework";
import { tryDagId, dagId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { validateDagRegistration, applyFugueYaml, missingEnvVars } from "../domain/dag-registration.js";
import { parseFugueYaml } from "../domain/config.js";
import type { FugueYaml } from "../domain/config.js";
import type { LoadResult, LoadError, BulkLoadResult, ModuleLoaderPort } from "../ports.js";

/** Bun's native YAML parser (not yet in @types/bun) — typed minimally here. */
const BunYAML = (Bun as unknown as { YAML?: { parse: (s: string) => unknown } }).YAML;

/**
 * The optional sibling `fugue.yaml`: missing → `ok(null)`; malformed → `err`,
 * an isolated load failure, since ignoring deployment config would mask mistakes.
 */
const loadFugueYaml = async (modulePath: string): Promise<Result<FugueYaml | null, HostError>> => {
  const yamlPath = join(dirname(modulePath), "fugue.yaml");
  let text: string;
  try {
    text = await readFile(yamlPath, "utf-8");
  } catch (e) {
    const probe = probeErrorCode(e);
    if (probe.kind === "code" && probe.code === "ENOENT") return ok(null);
    return err({ kind: "config-invalid", message: `Cannot read ${yamlPath}: ${safeErrorMessage(e)}` });
  }
  // Report a missing Bun.YAML as such, not as a malformed operator file.
  if (typeof BunYAML?.parse !== "function") {
    return err({ kind: "config-invalid", message: `Cannot parse ${yamlPath}: Bun.YAML API unavailable in this runtime` });
  }
  let parsed: unknown;
  try {
    parsed = BunYAML.parse(text);
  } catch (e) {
    return err({ kind: "config-invalid", message: `Malformed fugue.yaml at ${yamlPath}: ${safeErrorMessage(e)}` });
  }
  return parseFugueYaml(parsed, yamlPath);
};

/** Total stack extraction for import diagnostics; hostile accessors mean no stack. */
const safeImportStack = (error: unknown): string | undefined => {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") {
    return undefined;
  }
  try {
    const stack = Reflect.get(error, "stack");
    return typeof stack === "string" ? stack : undefined;
  } catch {
    return undefined;
  }
};

/** Prompt diagnostics are secondary to the loader's Result/no-throw contract. */
const reportPromptError = (
  handler: ((path: string, error: unknown) => void) | undefined,
  path: string,
  error: unknown,
): void => {
  try {
    handler?.(path, error);
  } catch {
    // A broken diagnostic sink must not turn a best-effort prompt read into a rejection.
  }
};

/** @satisfies FR-004, NFR-010 */
export const loadDagModule = async (
  modulePath: string,
  sha: GitSha,
  onPromptError?: (path: string, e: unknown) => void,
  env: Record<string, string | undefined> = process.env,
): Promise<Result<LoadResult, HostError>> => {
  let mod: unknown;

  try {
    // Bun treats ?v=X as a distinct specifier: fresh evaluation per SHA.
    mod = await import(`${modulePath}?v=${sha}`);
  } catch (e) {
    return err({
      kind: "import-failed",
      path: modulePath,
      message: safeErrorMessage(e),
      stack: safeImportStack(e),
    });
  }

  const defaultExport = (mod as Record<string, unknown>)?.default;
  if (defaultExport === undefined || defaultExport === null) {
    return err({
      kind: "no-default-export",
      path: modulePath,
    });
  }

  const validation = validateDagRegistration(defaultExport);
  if (!validation.ok) {
    return validation;
  }

  const baseRegistration = validation.value;
  const idResult = tryDagId(baseRegistration.dag.id);
  if (!idResult.ok) {
    return err({
      kind: "dag-validation-failed",
      dagId: dagId("unknown"),
      reason: `Invalid DAG ID: ${idResult.error}`,
      message: `DagRegistration has invalid ID '${baseRegistration.dag.id}': ${idResult.error}`,
    });
  }

  // fugue.yaml overrides dag.ts config.
  const yamlResult = await loadFugueYaml(modulePath);
  if (!yamlResult.ok) {
    return yamlResult;
  }
  const yaml = yamlResult.value;
  const registration = yaml ? applyFugueYaml(baseRegistration, yaml) : baseRegistration;

  if (yaml && yaml.env.length > 0) {
    const missing = missingEnvVars(yaml.env, env);
    if (missing.length > 0) {
      return err({
        kind: "dag-validation-failed",
        dagId: idResult.value,
        reason: `Missing required env vars: ${missing.join(", ")}`,
        message: `DAG '${idResult.value}' declares required env vars not set in the host: ${missing.join(", ")}`,
      });
    }
  }

  const promptErrorHandler = onPromptError ?? ((path: string, e: unknown) => {
    console.warn(`[module-loader] Failed to read prompt file '${path}': ${safeErrorMessage(e)}`);
  });
  const promptsResult = await loadPromptsForModule(modulePath, promptErrorHandler);
  if (!promptsResult.ok) return promptsResult;
  const prompts = promptsResult.value;

  const registryResult = await validatePromptRegistry(modulePath, prompts, idResult.value);
  if (!registryResult.ok) {
    return registryResult;
  }

  return ok({
    id: idResult.value,
    registration,
    modulePath,
    prompts,
    team: yaml?.team,
    owner: yaml?.owner,
  });
};

/**
 * Opt-in prompt versioning via prompts/registry.json, the framework
 * `FilePromptRegistry` contract (`{ "<name>": { version, hash } }`). When present,
 * any malformed entry, unregistered prompt, missing prompt file or hash mismatch
 * fails the DAG load, so a prompt edited without a version bump cannot deploy.
 */
const validatePromptRegistry = async (
  modulePath: string,
  prompts: ReadonlyMap<string, string>,
  forDagId: DagId,
): Promise<Result<void, HostError>> => {
  const registryPath = join(dirname(modulePath), "prompts", "registry.json");
  let raw: string;
  try {
    raw = await readFile(registryPath, "utf-8");
  } catch (e) {
    const probe = probeErrorCode(e);
    if (probe.kind === "code" && probe.code === "ENOENT") return ok(undefined); // opt-in
    return err({
      kind: "dag-validation-failed",
      dagId: forDagId,
      reason: `Cannot read prompt registry: ${safeErrorMessage(e)}`,
      message: `DAG '${forDagId}': cannot read ${registryPath}`,
    });
  }

  const invalid = (reason: string): Result<void, HostError> =>
    err({
      kind: "dag-validation-failed",
      dagId: forDagId,
      reason,
      message: `DAG '${forDagId}' prompt registry: ${reason}`,
    });

  let registry: unknown;
  try {
    registry = JSON.parse(raw);
  } catch (e) {
    return invalid(`registry.json is not valid JSON: ${safeErrorMessage(e)}`);
  }
  if (registry === null || typeof registry !== "object" || Array.isArray(registry)) {
    return invalid("registry.json must be an object keyed by prompt name");
  }

  const entries = registry as Record<string, unknown>;
  const problems: string[] = [];

  for (const [name, entry] of Object.entries(entries)) {
    const e = entry as { version?: unknown; hash?: unknown } | null;
    if (e === null || typeof e !== "object" || typeof e.version !== "string" || typeof e.hash !== "string") {
      problems.push(`'${name}': entry must be { version: string, hash: string }`);
      continue;
    }
    const text = prompts.get(name);
    if (text === undefined) {
      problems.push(`'${name}': registered but prompts/${name}.txt is missing`);
      continue;
    }
    const actual = computePromptHash(text);
    if (actual !== e.hash) {
      problems.push(`'${name}': hash mismatch (registry ${e.hash}, file ${actual}) — prompt edited without version bump`);
    }
  }
  for (const name of prompts.keys()) {
    if (!(name in entries)) {
      problems.push(`'${name}': prompt file present but not in registry.json`);
    }
  }

  if (problems.length > 0) {
    return invalid(problems.join("; "));
  }
  return ok(undefined);
};

/**
 * The `.txt` files of the sibling prompts/ directory. Only an absent directory is
 * `ok(empty)`; any read failure is an error, so a partial prompt set can never
 * register and later masquerade as `prompt-not-found`.
 */
export const loadPromptsForModule = async (
  modulePath: string,
  onFileError?: (path: string, error: unknown) => void,
): Promise<Result<ReadonlyMap<string, string>, HostError>> => {
  const promptsDir = join(dirname(modulePath), "prompts");
  const map = new Map<string, string>();
  const readFailure = (path: string, error: unknown): Result<ReadonlyMap<string, string>, HostError> => {
    reportPromptError(onFileError, path, error);
    return err({
      kind: "config-invalid",
      message: `Cannot read prompt asset ${path}: ${safeErrorMessage(error)}`,
    });
  };

  let entries: string[];
  try {
    entries = await readdir(promptsDir);
  } catch (e) {
    const probe = probeErrorCode(e);
    return probe.kind === "code" && probe.code === "ENOENT"
      ? ok(map)
      : readFailure(promptsDir, e);
  }

  for (const entry of entries) {
    if (!entry.endsWith(".txt")) continue;
    const filePath = join(promptsDir, entry);
    try {
      const text = await readFile(filePath, "utf-8");
      map.set(entry.slice(0, -4), text);
    } catch (e) {
      return readFailure(filePath, e);
    }
  }

  return ok(map);
};

/**
 * Whether a `dag.ts` path, RELATIVE to the dags root, is a deployable DAG: false
 * when any segment is `node_modules`. Judged on the relative path so a dags root
 * that itself sits under a node_modules ancestor still discovers its DAGs.
 * Exported for tests.
 */
export const isDeployableDagPath = (relativePath: string): boolean =>
  !relativePath.split(/[\\/]/).includes("node_modules");

/**
 * Sorted absolute paths of every `dag.ts` at any depth under `dagsRoot`, which
 * may be the repo root (`dags/{team}/.../{name}/dag.ts`, team = first folder,
 * see `extractTeam`) or the dags root itself. Any file named `dag.ts` marks a
 * DAG root. Paths inside a node_modules/ below `dagsRoot` are excluded: a baked
 * image's dependency may ship its own example `dag.ts` (see `isDeployableDagPath`).
 */
export const discoverDagPaths = async (dagsRoot: string): Promise<Result<string[], HostError>> => {
  try {
    const paths: string[] = [];
    for await (const relativePath of new Bun.Glob("**/dag.ts").scan({ cwd: dagsRoot })) {
      if (isDeployableDagPath(relativePath)) paths.push(resolve(dagsRoot, relativePath));
    }
    return ok(paths.sort());
  } catch (e) {
    return err({
      kind: "discovery-failed",
      dagsRoot,
      message: safeErrorMessage(e),
    });
  }
};

/** Per-DAG failures are isolated (NFR-010). */
export const loadAll = async (
  dagsRoot: string,
  sha: GitSha,
  onPromptError?: (path: string, e: unknown) => void,
  env: Record<string, string | undefined> = process.env,
): Promise<BulkLoadResult> => {
  const pathsResult = await discoverDagPaths(dagsRoot);
  if (!pathsResult.ok) {
    return { loaded: [], errors: [{ path: dagsRoot, error: pathsResult.error }] };
  }

  const paths = pathsResult.value;
  const loaded: LoadResult[] = [];
  const errors: LoadError[] = [];

  for (const path of paths) {
    const result = await loadDagModule(path, sha, onPromptError, env);
    if (result.ok) {
      loaded.push(result.value);
    } else {
      errors.push({ path, error: result.error });
    }
  }

  return { loaded, errors };
};

/** Without `logger`, prompt-file read errors go to console.warn. */
export const createModuleLoader = (logger?: import("../ports.js").LogPort): ModuleLoaderPort => {
  const onPromptError: ((path: string, e: unknown) => void) | undefined = logger
    ? (path, e) => logger.warn("[module-loader] Failed to read prompt file", {
        promptPath: path,
        error: safeErrorMessage(e),
      })
    : undefined;
  return {
    loadDagModule: (modulePath, sha) => loadDagModule(modulePath, sha, onPromptError),
    discoverDagPaths,
    loadAll: (dagsRoot, sha) => loadAll(dagsRoot, sha, onPromptError),
  };
};
