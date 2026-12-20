/**
 * Env-file `SecretsSource` adapter (AD-6 default): reads a mounted per-tenant
 * env file. Constructed only in the worker; the supervisor never imports it
 * (multi-tenant spec FR-005, FR-006, SC-002).
 *
 * Fail-closed (multi-tenant spec FR-006): a missing or unreadable file, a
 * malformed line, a bad key or a duplicate key is a `config-invalid` Left; a
 * skipped line would silently drop a secret. An empty file is a valid empty map.
 * No error interpolates a value, and the adapter does not log (mirrors
 * keycloak-entra spec NFR-014).
 *
 * @satisfies multi-tenant spec FR-031 — resolves the per-tenant secrets reference; wired only inside the owning worker.
 * @satisfies multi-tenant spec FR-006 — fail-closed: any read/parse problem is a Left, never a partial map.
 */

import { readFileSync } from "node:fs";
import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { SecretsRef } from "../../domain/tenant.js";
import type { HostError } from "../../domain/host-error.js";
import type { ResolvedSecrets, SecretsSource } from "./secrets-source.js";

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Callers pass only the path and a structural reason, never a value. */
const parseError = (refPath: string, reason: string): Result<never, HostError> =>
  err({ kind: "config-invalid", message: `env-file secrets source '${refPath}': ${reason}` });

/**
 * Double quotes support `\n \r \t \\ \"` (so a PEM key fits on one line);
 * single quotes are literal (shell semantics); a bare value is verbatim.
 * `undefined` for an unterminated quote, so the caller fails closed.
 */
const unquote = (raw: string): { readonly value: string } | undefined => {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    // An odd run of trailing backslashes means the closing quote was escaped and
    // the value is unterminated (`"abc\"`); fail closed rather than truncate.
    let trailingBackslashes = 0;
    for (let i = inner.length - 1; i >= 0 && inner[i] === "\\"; i--) trailingBackslashes++;
    if (trailingBackslashes % 2 === 1) return undefined;
    let out = "";
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === "\\" && i + 1 < inner.length) {
        const n = inner[i + 1];
        out +=
          n === "n" ? "\n" :
          n === "r" ? "\r" :
          n === "t" ? "\t" :
          n === '"' ? '"' :
          n === "\\" ? "\\" :
          `\\${n}`; // unknown escape: keep both chars verbatim
        i++;
        continue;
      }
      out += c;
    }
    return { value: out };
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return { value: raw.slice(1, -1) };
  }
  if (raw.startsWith('"') || raw.startsWith("'")) {
    return undefined;
  }
  return { value: raw };
};

/**
 * Pure env-file parser. `#` starts a comment only at the start of a trimmed line.
 *
 * @param refPath used only in error messages.
 */
export const parseEnvFile = (refPath: string, content: string): Result<ResolvedSecrets, HostError> => {
  const out: Record<string, string> = Object.create(null);
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();

    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      return parseError(refPath, `malformed line ${lineNo}: expected KEY=VALUE`);
    }

    let key = trimmed.slice(0, eq).trim();
    if (key.startsWith("export ")) key = key.slice("export ".length).trim();

    if (!ENV_KEY_REGEX.test(key)) {
      return parseError(refPath, `invalid key on line ${lineNo}: must match ${ENV_KEY_REGEX.source}`);
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      return parseError(refPath, `duplicate key '${key}' on line ${lineNo}`);
    }

    const rawValue = trimmed.slice(eq + 1).trim();
    const unquoted = unquote(rawValue);
    if (unquoted === undefined) {
      return parseError(refPath, `malformed quoted value for key '${key}' on line ${lineNo}`);
    }
    out[key] = unquoted.value;
  }

  return ok(Object.freeze({ ...out }) as ResolvedSecrets);
};

/** Reads the file at the ref's path on each call (synchronous, per the port). */
export const createEnvFileSecretsSource = (): SecretsSource => {
  return (ref: SecretsRef): Result<ResolvedSecrets, HostError> => {
    // For this adapter a `SecretsRef` is the env-file path.
    const refPath = ref as string;

    let content: string;
    try {
      content = readFileSync(refPath, "utf8");
    } catch (e) {
      const code =
        typeof e === "object" && e !== null && "code" in e && typeof (e as { code?: unknown }).code === "string"
          ? (e as { code: string }).code
          : "unknown";
      return parseError(refPath, `unreadable (${code})`);
    }

    return parseEnvFile(refPath, content);
  };
};
