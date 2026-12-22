// fugue prompts — maintain a DAG's prompts/registry.json (prompt versioning).
//
// `sync`  rewrites registry.json from the prompt files: new prompts get
//         version 1.0.0, edited prompts get a PATCH bump + new hash,
//         entries whose file disappeared are dropped. Idempotent.
// `check` verifies registry.json matches the prompt files without writing —
//         the CI half of the workflow (exit 1 on any drift).
//
// The host validates the same contract at load time, fail-closed.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { computePromptHash } from "../prompts/hash.js";
import { ok, err, type Result } from "../types/result.js";

export interface RegistryEntry {
  readonly version: string;
  readonly hash: string;
}

/** The registry entry a new prompt gets; shared by sync and the `fugue new` scaffold. */
export const freshRegistryEntry = (body: string): RegistryEntry => ({
  version: "1.0.0",
  hash: computePromptHash(body),
});

/**
 * Canonical key order: raw UTF-16 codepoint comparison, never `localeCompare`
 * (host-locale dependent, so two machines could write different bytes).
 */
const codepointCompare = (a: string, b: string): number => {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};

/**
 * The prompts/registry.json byte format: 2-space JSON, keys in codepoint
 * order, trailing newline. Shared by every writer so `check` sees no spurious diff.
 */
export const serializeRegistry = (entries: Record<string, RegistryEntry>): string => {
  const sorted = Object.fromEntries(
    Object.entries(entries).sort(([a], [b]) => codepointCompare(a, b)),
  );
  return `${JSON.stringify(sorted, null, 2)}\n`;
};

type PromptStatus = "unchanged" | "added" | "bumped" | "removed";

type PromptReport = { version: string; hash: string; status: PromptStatus };

interface PromptsResult {
  readonly ok: boolean;
  readonly registryPath: string;
  readonly prompts: Record<string, PromptReport>;
  readonly problems: readonly string[];
}

const PROMPTS_DIR = "prompts";
const REGISTRY_FILE = "registry.json";

const bumpPatch = (version: string): string => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return "1.0.0"; // non-semver registry entry — reset to a known shape
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
};

/** Each prompt file of a DAG directory, by prompt name; empty without a prompts/ directory. */
export const readPromptFiles = async (dagDir: string): Promise<ReadonlyMap<string, string>> => {
  const dir = join(dagDir, PROMPTS_DIR);
  const map = new Map<string, string>();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (e) {
    // Only a missing dir means "nothing to version"; any other errno would
    // otherwise let sync mark every prompt removed and rewrite the registry to {}.
    if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return map;
    throw e;
  }
  // Codepoint order makes every derived result independent of readdir order.
  for (const entry of [...entries].sort(codepointCompare)) {
    if (!entry.endsWith(".txt")) continue;
    map.set(entry.slice(0, -4), await readFile(join(dir, entry), "utf-8"));
  }
  return map;
};

const readRegistry = async (registryPath: string): Promise<Record<string, RegistryEntry>> => {
  let raw: string;
  try {
    raw = await readFile(registryPath, "utf-8");
  } catch (e) {
    // Only a missing file means "no registry yet"; treating any other errno as
    // {} would discard the version history on the next sync.
    if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return {};
    throw e;
  }
  const parsed = JSON.parse(raw) as unknown; // malformed JSON throws → caller reports
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("registry.json must be an object keyed by prompt name");
  }
  // Name the offending key so a hand-edited registry is fixable from the message.
  for (const [name, entry] of Object.entries(parsed)) {
    const e = entry as { version?: unknown; hash?: unknown } | null;
    if (
      e === null ||
      typeof e !== "object" ||
      Array.isArray(e) ||
      typeof e.version !== "string" ||
      typeof e.hash !== "string"
    ) {
      throw new Error(
        `registry.json entry '${name}' must be { "version": string, "hash": string }`,
      );
    }
  }
  return parsed as Record<string, RegistryEntry>;
};

interface PromptsInputs {
  readonly files: ReadonlyMap<string, string>;
  readonly existing: Record<string, RegistryEntry>;
}

// The error arm is the command's finished envelope; callers return it as-is.
const unreadableResult = (registryPath: string, problem: string): Result<never, PromptsResult> =>
  err({ ok: false, registryPath, prompts: {}, problems: [problem] });

// The shared read half of `sync` and `check`. `registryHint` is appended to the
// "registry.json unreadable" problem (sync tells the operator how to recover).
const loadPromptsInputs = async (
  dagDir: string,
  registryPath: string,
  registryHint: string,
): Promise<Result<PromptsInputs, PromptsResult>> => {
  let files: ReadonlyMap<string, string>;
  try {
    files = await readPromptFiles(dagDir);
  } catch (e) {
    return unreadableResult(registryPath, `prompts/ unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Sync fails rather than overwrite a corrupt registry and lose its history.
  try {
    return ok({ files, existing: await readRegistry(registryPath) });
  } catch (e) {
    return unreadableResult(
      registryPath,
      `registry.json unreadable: ${e instanceof Error ? e.message : String(e)}${registryHint}`,
    );
  }
};

// Prompt names are filesystem-derived: `existing["constructor"]` would read
// through the prototype chain.
const readRegistryEntry = (
  existing: Record<string, RegistryEntry>,
  name: string,
): RegistryEntry | undefined => (Object.hasOwn(existing, name) ? existing[name] : undefined);

const syncPromptEntry = (
  text: string,
  prior: RegistryEntry | undefined,
): { readonly entry: RegistryEntry; readonly status: PromptStatus } => {
  if (prior === undefined) return { entry: freshRegistryEntry(text), status: "added" };
  const hash = computePromptHash(text);
  if (prior.hash !== hash) return { entry: { version: bumpPatch(prior.version), hash }, status: "bumped" };
  return { entry: prior, status: "unchanged" };
};

// Accumulate in Maps, not Records: a prompt named __proto__.txt would hit the
// object-literal prototype setter and silently vanish. Object.fromEntries at
// the serialization edge defines own properties only.
const planSync = (
  files: ReadonlyMap<string, string>,
  existing: Record<string, RegistryEntry>,
): { readonly prompts: Map<string, PromptReport>; readonly next: Map<string, RegistryEntry> } => {
  const prompts = new Map<string, PromptReport>();
  const next = new Map<string, RegistryEntry>();
  for (const [name, text] of files) {
    const { entry, status } = syncPromptEntry(text, readRegistryEntry(existing, name));
    next.set(name, entry);
    prompts.set(name, { ...entry, status });
  }
  for (const name of Object.keys(existing)) {
    if (!files.has(name)) prompts.set(name, { ...existing[name]!, status: "removed" });
  }
  return { prompts, next };
};

/** `fugue prompts sync <dagDir>` — rewrite registry.json from the prompt files. */
export const runPromptsSync = async (dagDir: string): Promise<PromptsResult> => {
  const registryPath = join(dagDir, PROMPTS_DIR, REGISTRY_FILE);

  const inputs = await loadPromptsInputs(
    dagDir,
    registryPath,
    " — fix or remove it, then re-run `fugue prompts sync`",
  );
  if (!inputs.ok) return inputs.error;
  const { files, existing } = inputs.value;

  const { prompts, next } = planSync(files, existing);

  // Fold a write failure into the envelope, keeping the stack.
  try {
    if (files.size > 0 || Object.keys(existing).length > 0) {
      await writeFile(registryPath, serializeRegistry(Object.fromEntries(next)), "utf-8");
    }
  } catch (e) {
    return {
      ok: false,
      registryPath,
      prompts: Object.fromEntries(prompts),
      problems: [`registry write failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`],
    };
  }
  return { ok: true, registryPath, prompts: Object.fromEntries(prompts), problems: [] };
};

// Every way registry.json can disagree with the prompt files, plus the status
// of each registered file. Maps for the same reason as `planSync`.
const checkRegistryDrift = (
  files: ReadonlyMap<string, string>,
  existing: Record<string, RegistryEntry>,
): { readonly problems: string[]; readonly prompts: Map<string, PromptReport> } => {
  const problems: string[] = [];
  const prompts = new Map<string, PromptReport>();

  if (files.size > 0 && Object.keys(existing).length === 0) {
    problems.push("prompts exist but registry.json is missing or empty — run `fugue prompts sync`");
  }
  for (const [name, text] of files) {
    const hash = computePromptHash(text);
    const prior = readRegistryEntry(existing, name);
    if (prior === undefined) {
      problems.push(`'${name}': not in registry.json — run \`fugue prompts sync\``);
    } else if (prior.hash !== hash) {
      problems.push(`'${name}': hash mismatch — prompt edited without version bump, run \`fugue prompts sync\``);
      prompts.set(name, { ...prior, status: "bumped" });
    } else {
      prompts.set(name, { ...prior, status: "unchanged" });
    }
  }
  for (const name of Object.keys(existing)) {
    if (!files.has(name)) problems.push(`'${name}': registered but prompts/${name}.txt is missing`);
  }
  return { problems, prompts };
};

/** `fugue prompts check <dagDir>` — verify registry.json matches the files (no writes). */
export const runPromptsCheck = async (dagDir: string): Promise<PromptsResult> => {
  const registryPath = join(dagDir, PROMPTS_DIR, REGISTRY_FILE);

  const inputs = await loadPromptsInputs(dagDir, registryPath, "");
  if (!inputs.ok) return inputs.error;

  const { problems, prompts } = checkRegistryDrift(inputs.value.files, inputs.value.existing);
  return { ok: problems.length === 0, registryPath, prompts: Object.fromEntries(prompts), problems };
};
