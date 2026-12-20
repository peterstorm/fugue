// Durable event journal + atomic projections for the file backend (ADR-0076/ADR-0078).
//
//   <directory>/events/<NNNNNN>-<digest>.json   immutable event records
//   <directory>/events/append.lock/             transient append lock
//   <directory>/checkpoint.json                 atomic projection of { schemaVersion, data: { state, context } }
//   <directory>/progress.json                   atomic projection of { percent }
//
// `appendEvent` runs list → dedup → `sequence = count` → atomic rename under
// the per-directory lock, so sequences are contiguous in acquisition order;
// the order of truly concurrent calls is the scheduler's (FR-013, ADR-0078).
//
// Dedup is the durable listing itself: a keyed append whose
// `sha256hex(dedupKey)` suffix is already listed is a no-op. Across a crash the
// same key re-derives the same filename, so the listing converges on exactly
// one record (SC-003). Keyless appends are content-addressed by `eventDigestOf`
// and never dedup, as in-memory/Redis.
//
// `writeCheckpoint`/`writeProgress` commit via `atomicWriteFile` (FR-006/FR-007)
// and are lock-free under the single-writer contract (ADR-0078); the resume
// proof backstops a violation.
//
// Failure surface (ADR-0080): `JobLike` methods have no error channel, so every
// failure throws a typed `cache-error` naming the operation and run directory.
// A failed append is never swallowed: it aborts the transition so the retry
// re-derives it. No plain runtime exception crosses this shell (FR-040).
//
// Symlink policy — a deliberate divergence from the file checkpointer, pinned
// in `file-journal.test.ts` and `file-atomic.test.ts`: the journal follows
// symlinks. Its trust boundary is the caller's run directory (a writer inside
// it could forge record bytes anyway) and record names are digests, not
// caller-controlled path material.

import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readCheckpointFile, listJsonFileNames } from "./event-log.js";
import type { RawCheckpointJson } from "./event-log.js";
import { atomicWriteFile, withFileLock } from "./atomic.js";
import { isAlreadyCommitted, planAppend, stampRecordedAt } from "./append-plan.js";
import {
  APPEND_LOCK,
  CHECKPOINT_FILE,
  EVENTS_DIR,
  PROGRESS_FILE,
  parseEventFileName,
} from "./layout.js";
import { parseOptionalDedupKey } from "./event-record.js";
import type { DedupKey, RecordedAtMs } from "./event-record.js";
import { isFileCheckpointCommit } from "./checkpoint-record.js";
import type { FileCheckpointCommit } from "./checkpoint-record.js";
import { toJson } from "../state-machine/serialize.js";
import type { FrameworkError } from "../types/errors.js";
import { safeDiagnosticRender } from "../types/safe-error.js";
import { parseFileFactoryClock } from "./options.js";
import {
  fileOperationError,
  isFileBackendPathString,
  type FileOperation,
} from "./boundary-error.js";

/** Wrap a failure as a typed `cache-error` naming the run directory. */
const fsFailure = (
  operation: FileOperation,
  directory: string,
  error: unknown,
  failureClass?: "transient" | "permanent",
): FrameworkError =>
  fileOperationError(operation, `run directory ${directory}`, error, failureClass);

export interface FileJournalOptions {
  /** Stamps `recordedAtMs`; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** The durable store behind `createFileJob`; methods throw only typed `cache-error` (ADR-0080). */
export interface FileJournal {
  /** Durable append; a re-derived key is a no-op, keyless appends never dedup. */
  appendEvent(event: unknown, dedupKey?: string): Promise<void>;
  /** Atomic projection of an opaque commit minted by `serializeFileCheckpoint`. */
  writeCheckpoint(commit: FileCheckpointCommit<unknown, unknown>): Promise<void>;
  /** Atomic projection of `{ percent }`; a non-finite or out-of-range percent throws. */
  writeProgress(percent: number): Promise<void>;
  /** Raw `checkpoint.json`, or `null` only on ENOENT: any other errno throws,
   * since "no checkpoint" would silently start fresh. Parsing is the caller's. */
  readCheckpoint(): RawCheckpointJson | null;
}

// Re-exported for the `@fuguejs/framework/file` barrel.
export type { RawCheckpointJson } from "./event-log.js";
export { rawCheckpointJson } from "./event-log.js";

/**
 * Create the journal store for one run directory. No directory is created
 * until the first write; run-directory lifecycle is the consumer's concern
 * (FR-044).
 */
export const createFileJournal = (
  directory: string,
  opts: FileJournalOptions = {},
): FileJournal => {
  let now: () => number;
  try {
    if (!isFileBackendPathString(directory)) {
      throw new Error(
        `directory must be a non-empty NUL-free string, got ${safeDiagnosticRender(directory)}`,
      );
    }
    now = parseFileFactoryClock(opts);
  } catch (error) {
    throw fileOperationError("createFileJournal", "factory configuration", error);
  }
  const eventsDir = join(directory, EVENTS_DIR);
  const checkpointPath = join(directory, CHECKPOINT_FILE);
  const progressPath = join(directory, PROGRESS_FILE);

  /**
   * List the event files in append order (ADR-0076). Every `*.json` name must
   * match `parseEventFileName` and be a regular file: a foreign entry or a
   * squatting directory would otherwise inflate `sequence = count` (or dedup a
   * keyed append) and commit a record the strict reader rejects at resume.
   */
  const listEventFiles = (): readonly string[] => {
    let names: string[];
    try {
      names = listJsonFileNames(eventsDir);
    } catch (error) {
      throw fsFailure("appendEvent", directory, error);
    }
    for (const name of names) {
      const entryPath = join(eventsDir, name);
      if (parseEventFileName(name) === null) {
        throw fsFailure(
          "appendEvent",
          directory,
          new Error(
            `${entryPath} does not match the event-file naming contract (eventFileName: 6-digit zero-padded sequence + "-" + 64-hex digest + ".json") — a foreign or stale *.json entry would silently inflate the sequence and commit a record the strict reader rejects; fail closed at append time (FR-009)`,
          ),
          // Deterministic: only manual removal clears it.
          "permanent",
        );
      }
      let isRegular: boolean;
      try {
        isRegular = statSync(entryPath).isFile();
      } catch (error) {
        throw fsFailure("appendEvent", directory, error);
      }
      if (!isRegular) {
        throw fsFailure(
          "appendEvent",
          directory,
          new Error(
            `${entryPath} is not a regular file — a directory (or other non-regular file) wearing a record name is listed by the name-only *.json filter but must not be counted as an event: it would silently inflate the sequence and could dedup a keyed append as a no-op; fail closed at append time, parity with the strict reader (FR-009)`,
          ),
          "permanent",
        );
      }
    }
    return names;
  };

  // Only omission or `undefined` means keyless; `null` must not be coalesced away.
  const parseAppendDedupKey = (suppliedDedupKey: unknown): DedupKey => {
    const parsedKey = parseOptionalDedupKey(suppliedDedupKey);
    if (!parsedKey.ok) {
      throw fileOperationError(
        "appendEvent",
        `run directory ${directory}`,
        `${parsedKey.error}; value is not FR-015-valid — expected omitted/undefined, explicit keyless "", or keyed ^[A-Za-z0-9:_-]{1,256}$ with no "|"; if this came from runStateMachine's "|"-bearing fallback, inject a digest-based computeDedupKey`,
        "permanent",
      );
    }
    return parsedKey.value;
  };

  const stampUnderLock = (): RecordedAtMs => {
    const stamp = stampRecordedAt(now);
    if (stamp.ok) return stamp.value;
    throw fileOperationError("appendEvent", `run directory ${directory}`, stamp.error, "permanent");
  };

  // The lock body: list, dedup, stamp, plan, commit.
  const appendUnderLock = (event: unknown, key: DedupKey): void => {
    const existing = listEventFiles();

    // Dedup before the clock, so a deduped append cannot fail on it (SC-003).
    if (isAlreadyCommitted(existing, key)) return;

    const recordedAtMs = stampUnderLock();

    // Both throw already-typed failures; a failure here ends up wrapped by
    // `withFileLock` (naming the lock path) and then by `appendEvent`.
    const plan = planAppend({ existing, dedupKey: key, recordedAtMs, event, directory });
    atomicWriteFile(join(eventsDir, plan.fileName), plan.json);
  };

  const appendEvent = async (event: unknown, suppliedDedupKey?: unknown): Promise<void> => {
    const key = parseAppendDedupKey(suppliedDedupKey);
    try {
      mkdirSync(eventsDir, { recursive: true });
    } catch (error) {
      throw fsFailure("appendEvent", directory, error);
    }

    // `withFileLock` keeps a body failure primary over a release failure;
    // both are re-tagged at the public boundary (ADR-0080).
    const lockPath = join(eventsDir, APPEND_LOCK);
    try {
      await withFileLock(lockPath, () => appendUnderLock(event, key));
    } catch (error) {
      throw fsFailure("appendEvent", directory, error);
    }
  };

  const writeCheckpoint = async (
    commit: FileCheckpointCommit<unknown, unknown>,
  ): Promise<void> => {
    try {
      if (!isFileCheckpointCommit(commit)) {
        throw new TypeError(
          `checkpoint must be an opaque commit minted by serializeFileCheckpoint, got ${safeDiagnosticRender(commit)}`,
        );
      }
    } catch (error) {
      throw fileOperationError(
        "writeCheckpoint",
        checkpointPath,
        error,
        "permanent",
      );
    }
    try {
      mkdirSync(directory, { recursive: true });
      atomicWriteFile(checkpointPath, commit.json);
    } catch (error) {
      throw fsFailure("writeCheckpoint", directory, error);
    }
  };

  const writeProgress = async (percent: number): Promise<void> => {
    // A non-finite percent would otherwise persist as `{"percent":null}`.
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100
    ) {
      throw fileOperationError(
        "writeProgress",
        progressPath,
        `percent must be a finite number in [0, 100], got ${safeDiagnosticRender(percent)}`,
        "permanent",
      );
    }
    const json = toJson({ percent });
    try {
      mkdirSync(directory, { recursive: true });
      atomicWriteFile(progressPath, json);
    } catch (error) {
      throw fsFailure("writeProgress", directory, error);
    }
  };

  const readCheckpoint = (): RawCheckpointJson | null => readCheckpointFile(directory);

  return { appendEvent, writeCheckpoint, writeProgress, readCheckpoint };
};
