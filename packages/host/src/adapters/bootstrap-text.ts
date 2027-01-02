/**
 * Declarative bootstrap text sources (ADR-0064): a mounted file path wins over
 * the inline JSON form, and a file read failure is a `config-invalid` HostError
 * that names only the path and errno code, never the content.
 */

import { readFileSync } from "node:fs";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";

export type BootstrapTextSource = { readonly source: string; readonly raw: string };

/** Read a bootstrap file; an unreadable path names only the path and code. */
export const readBootstrapFile = (path: string): Result<string, HostError> => {
  try {
    return ok(readFileSync(path, "utf8"));
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "unknown";
    return err({ kind: "config-invalid", message: `bootstrap file '${path}' unreadable (${code})` });
  }
};

/** A mounted `*Path` takes precedence over the inline JSON; neither set is `undefined`. */
export const resolveBootstrapText = (
  kind: string,
  filePath: string | undefined,
  inline: string | undefined,
  readFile: (path: string) => Result<string, HostError>,
): Result<BootstrapTextSource | undefined, HostError> => {
  if (filePath !== undefined && filePath.trim().length > 0) {
    const read = readFile(filePath);
    if (!read.ok) return err(read.error);
    return ok({ source: filePath, raw: read.value });
  }
  if (inline !== undefined && inline.trim().length > 0) {
    return ok({ source: `${kind} (inline)`, raw: inline });
  }
  return ok(undefined);
};
