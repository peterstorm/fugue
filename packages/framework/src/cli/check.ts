/**
 * fugue check — lint every DAG under a directory (#238).
 *
 * The repository-wide counterpart of `fugue lint <file>`: discovers every
 * `dag.ts` below `root` (skipping `node_modules` and VCS metadata), lints each
 * one, and answers one JSON report. A broken DAG never hides the others: every
 * file is checked and reported; `ok` is true only when every DAG passed.
 */

import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { runLint } from "./lint.js";
import { resolveRoot } from "./paths.js";
import type { LintResult } from "./types.js";

/** Directories never descended into: dependency trees and VCS metadata. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".hg", ".svn"]);

export interface CheckedDag {
  /** Absolute path of the checked `dag.ts`. */
  readonly path: string;
  /** The same path, POSIX-separated and relative to `root`, for a stable report. */
  readonly relativePath: string;
  readonly result: LintResult;
}

export interface CheckResult {
  readonly ok: boolean;
  readonly root: string;
  readonly checked: number;
  readonly failed: number;
  readonly dags: readonly CheckedDag[];
  /** Present when the directory could not be checked at all (missing, no DAGs, unreadable). */
  readonly problem?: string;
}

const toPosix = (path: string): string => path.split(sep).join("/");

const collectDagFiles = async (directory: string): Promise<string[]> => {
  const found: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await visit(path);
      } else if (entry.isFile() && entry.name === "dag.ts") {
        found.push(path);
      }
    }
  };
  await visit(directory);
  return found;
};

const refusal = (root: string, problem: string): CheckResult => ({
  ok: false,
  root,
  checked: 0,
  failed: 0,
  dags: [],
  problem,
});

/** Lint every `dag.ts` below `rootInput` (resolved against `cwd`). */
export const runCheck = async (rootInput: string, cwd: string = process.cwd()): Promise<CheckResult> => {
  const root = resolveRoot(rootInput, cwd);
  let directory = false;
  try {
    directory = (await stat(root)).isDirectory();
  } catch (error) {
    return refusal(root, `cannot read '${root}': ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!directory) {
    return refusal(root, `'${root}' is not a directory — use fugue lint for a single DAG file`);
  }

  let files: string[];
  try {
    files = await collectDagFiles(root);
  } catch (error) {
    return refusal(root, `cannot scan '${root}': ${error instanceof Error ? error.message : String(error)}`);
  }
  if (files.length === 0) {
    return refusal(root, `no dag.ts files found under '${root}'`);
  }

  const dags: CheckedDag[] = [];
  for (const path of files) {
    dags.push({
      path,
      relativePath: toPosix(relative(root, path)),
      result: await runLint(path),
    });
  }
  const failed = dags.filter((dag) => !dag.result.ok).length;
  return { ok: failed === 0, root, checked: dags.length, failed, dags };
};
