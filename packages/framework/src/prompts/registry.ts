import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type Result, ok, err } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { computePromptHash } from "./hash.js";

export interface PromptEntry {
  readonly text: string;
  readonly hash: string;
  readonly version: string;
}

export interface PromptRegistry {
  load(name: string): Promise<Result<PromptEntry, FrameworkError>>;
}

/** The entry shape the registry document must carry per prompt name. */
type RegistryEntry = { readonly version: string; readonly hash: string };

const promptNotFound = (promptName: string, reason: string): FrameworkError => ({
  kind: "prompt-not-found",
  promptName,
  reason,
});

const isJsonObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseRegistryEntry = (raw: unknown): RegistryEntry | undefined =>
  isJsonObject(raw) && typeof raw.version === "string" && typeof raw.hash === "string"
    ? { version: raw.version, hash: raw.hash }
    : undefined;

/**
 * Parse the registry document and look `name` up in it. The file is wire data:
 * a non-object document, an inherited key, and an entry that is not
 * `{ version: string, hash: string }` each settle as a typed `prompt-not-found`.
 */
const lookupEntry = (
  registry: unknown,
  name: string,
): Result<RegistryEntry, FrameworkError> => {
  if (!isJsonObject(registry)) {
    return err(promptNotFound(name, "registry file is malformed: expected a JSON object"));
  }
  // Only absence is not-in-registry: a present-but-falsy entry is a malformed registry.
  const rawEntry: unknown = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (rawEntry === undefined) return err(promptNotFound(name, "not in registry"));
  const entry = parseRegistryEntry(rawEntry);
  return entry === undefined
    ? err(promptNotFound(name, "registry entry is malformed: expected { version: string, hash: string }"))
    : ok(entry);
};

/** A prompt file is one registered name mapped to one file inside `dir`. */
const promptFileOf = (dir: string, name: string): Result<string, FrameworkError> => {
  if (name.length === 0 || name === "." || name === ".." || /[\\/\0]/.test(name)) {
    return err(promptNotFound(name, "invalid prompt name: must be a single path segment"));
  }
  const root = resolve(dir);
  const absolute = resolve(root, `${name}.txt`);
  const rel = relative(root, absolute);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return err(promptNotFound(name, "invalid prompt name: escapes prompt directory"));
  }
  return ok(absolute);
};

export const FilePromptRegistry = ({
  dir,
  registryPath,
}: {
  readonly dir: string;
  readonly registryPath: string;
}): PromptRegistry => ({
  async load(name) {
    // Validate the registry entry before touching the prompt directory: an
    // unregistered or traversal name must never open a file outside it.
    let raw: string;
    try {
      raw = await readFile(registryPath, "utf-8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return err(promptNotFound(name, code === "ENOENT" ? "registry file does not exist" : `registry read failed: ${code ?? (e instanceof Error ? e.message : String(e))}`));
    }
    let registry: unknown;
    try {
      registry = JSON.parse(raw);
    } catch (e) {
      return err(
        promptNotFound(
          name,
          `registry file is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
    const entry = lookupEntry(registry, name);
    if (!entry.ok) return entry;
    const fileOf = promptFileOf(dir, name);
    if (!fileOf.ok) return fileOf;

    let text: string;
    try {
      text = await readFile(fileOf.value, "utf-8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return err(promptNotFound(name, code === "ENOENT" ? "file not found" : `file read failed: ${code ?? (e instanceof Error ? e.message : String(e))}`));
    }

    const hash = computePromptHash(text);
    if (entry.value.hash !== hash) {
      return err(
        promptNotFound(name, "hash mismatch — prompt edited without version bump"),
      );
    }

    return ok({ text, hash, version: entry.value.version });
  },
});
