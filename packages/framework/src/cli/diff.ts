// `fugue snapshot` and `fugue diff` (ADR-0120): compare a DAG with an earlier
// version of itself before it is deployed. This file reads; `version-diff.ts` decides.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { dagStampOf } from "../checkpoint/dag-stamp.js";
import { CHECKPOINT_FILE } from "../file/layout.js";
import { type Result, ok, err } from "../types/result.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { accept, all, mapChecked, noProblems, reject, scanArgs, type Checked, type Rejected } from "./arg-parsing.js";
import { importDagFile } from "./lint.js";
import { resolveRoot } from "./paths.js";
import { readPromptFiles } from "./prompts.js";
import { parseSnapshot, parseStoredCheckpoint, snapshotOf } from "./stored-version.js";
import { formatLintError } from "./types.js";
import { diffVersions, type DagVersion, type StoredCheckpoint, type StoredRuns, type VersionDiff } from "./version-diff.js";

export interface DiffArgs {
  readonly before: string;
  readonly after: string;
  /** A directory of stored runs. */
  readonly runs: string | undefined;
  /** Exit 1 unless the new version is safe for the parked runs. */
  readonly check: boolean;
}

export const parseDiffArgs = (args: readonly string[]): Checked<DiffArgs> => {
  const scanned = scanArgs(args, { valueFlags: ["--runs"], switches: ["--check"], maxPositionals: 2 });
  const [before, after] = scanned.positionals;
  const versions = before === undefined || after === undefined
    ? reject("diff needs two versions: <before> <after>, each a dag.ts or a saved snapshot (.json)")
    : accept({ before, after });
  return mapChecked(all(noProblems(scanned.problems), versions), ([, given]) =>
    ({ ...given, runs: scanned.value("--runs"), check: scanned.isSet("--check") }));
};

/** Run a read, with any failure as a message. */
const attempt = async <T>(read: () => Promise<T>): Promise<Result<T, string>> => {
  try {
    return ok(await read());
  } catch (error) {
    return err(safeErrorMessage(error));
  }
};

/** Import a DAG module and stamp it with the prompts beside it, as the host does. */
const readModuleVersion = async (path: string): Promise<Result<DagVersion, string>> => {
  const imported = await importDagFile(path);
  if (!imported.ok) return err(imported.errors.map(formatLintError).join("\n"));
  const { dag } = imported;
  return attempt(async () => {
    const prompts = await readPromptFiles(dirname(path));
    return { dagId: dag.id, stamp: dagStampOf(dag, { get: (name) => prompts.get(name) ?? null }) };
  });
};

const readSnapshot = async (path: string): Promise<Result<DagVersion, string>> => {
  const text = await attempt(() => readFile(path, "utf-8"));
  return text.ok ? parseSnapshot(text.value) : text;
};

const readVersion = async (path: string): Promise<Checked<DagVersion>> => {
  const absolute = resolveRoot(path, process.cwd());
  const version = await (extname(absolute) === ".json" ? readSnapshot(absolute) : readModuleVersion(absolute));
  return version.ok ? accept(version.value) : reject(`${path}: ${version.error}`);
};

type Entry =
  | { readonly kind: "run"; readonly run: string; readonly checkpoint: Result<StoredCheckpoint, string> }
  | { readonly kind: "other"; readonly name: string };

const readRun = async (run: string, file: string): Promise<Entry> => {
  const text = await attempt(() => readFile(file, "utf-8"));
  return { kind: "run", run, checkpoint: text.ok ? parseStoredCheckpoint(text.value) : text };
};

/** The names in a directory; none for a plain file. */
const namesIn = async (path: string): Promise<readonly string[]> => ((await stat(path)).isDirectory() ? readdir(path) : []);

/** One entry of the runs directory: a file runtime's run directory, or a checkpoint saved as `<run>.json`. */
const readEntry = async (directory: string, name: string): Promise<Entry> => {
  const path = join(directory, name);
  if (extname(name) === ".json") return readRun(basename(name, ".json"), path);
  const inside = await attempt(() => namesIn(path));
  // A run directory that cannot be opened may hold a parked run, so it is not skipped.
  if (!inside.ok) return { kind: "run", run: name, checkpoint: inside };
  return inside.value.includes(CHECKPOINT_FILE) ? readRun(name, join(path, CHECKPOINT_FILE)) : { kind: "other", name };
};

const storedRunsOf = (entries: readonly Entry[]): StoredRuns => ({
  runs: entries.flatMap((entry) => (entry.kind === "run" && entry.checkpoint.ok ? [{ run: entry.run, ...entry.checkpoint.value }] : [])),
  unreadable: entries.flatMap((entry) => (entry.kind === "run" && !entry.checkpoint.ok ? [{ run: entry.run, problem: entry.checkpoint.error }] : [])),
  ignored: entries.flatMap((entry) => (entry.kind === "other" ? [entry.name] : [])),
});

const readStoredRuns = async (path: string): Promise<Checked<StoredRuns>> => {
  const directory = resolveRoot(path, process.cwd());
  const names = await attempt(() => readdir(directory));
  if (!names.ok) return reject(`--runs ${path}: ${names.error}`);
  // The directory of one run, given itself.
  if (names.value.includes(CHECKPOINT_FILE)) {
    return accept(storedRunsOf([await readRun(basename(directory), join(directory, CHECKPOINT_FILE))]));
  }
  const entries: Entry[] = [];
  // One at a time: a checkpoint holds every output of its run, so many at once could exhaust memory.
  for (const name of names.value.sort()) entries.push(await readEntry(directory, name));
  return accept(storedRunsOf(entries));
};

/** `fugue snapshot <dag.ts>`: what `fugue diff` needs to know of this version once it is gone. */
export const runSnapshot = async (path: string) => {
  const version = await readVersion(path);
  return version.ok ? snapshotOf(version.value) : version;
};

/** `fugue diff <before> <after> [--runs <dir>]`. */
export const runDiff = async (
  { before, after, runs }: Omit<DiffArgs, "check">,
): Promise<({ readonly ok: true } & VersionDiff) | Rejected> => {
  const read = all(
    await readVersion(before),
    await readVersion(after),
    runs === undefined ? accept(null) : await readStoredRuns(runs),
  );
  return read.ok ? { ok: true, ...diffVersions(...read.value) } : read;
};
