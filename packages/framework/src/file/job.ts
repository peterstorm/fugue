// createFileJob — the kernel's durable `JobLike` adapter over a FileJournal
// (FR-001/FR-003).
//
// `createFileJob({ directory, initial, now? })` is the full kernel surface with
// in-memory/Redis semantics, durable and recoverable in a fresh process from
// the directory alone (FR-003, US1).
//
// Single-writer contract (ADR-0078):
//
//   - One `JobLike` writer per run directory. Appends are locked, but the
//     checkpoint/progress projections are lock-free, so a second writer is
//     out of contract (the resume proof backstops it).
//   - Any number of concurrent readers (`readFileEvents`).
//   - Run-directory lifecycle is the consumer's concern (FR-044).
//
// `initial` is a `JobSeed`: genesis `{ state, context }` or `{ resumed:
// checkpoint }` from `resumeFileJob`. Each `data` read returns a deeply
// immutable clone, so caller mutation can never diverge the working copy from
// the journal; `readFileJobSnapshot(job)` exposes that statically.
//
// Failure surface (ADR-0080): every rejection throws a typed `cache-error`
// naming operation and path. A failed append is never swallowed: it aborts the
// transition so the retry re-derives it (FR-004/FR-005).
//
// INV-1: `node:path` is the only Node built-in.

import { join } from "node:path";
import type { JobLike, KernelCheckpoint } from "../state-machine/types.js";
import { parseJobSeed, type JobSeed } from "../state-machine/job-seed.js";
import { createFileJournal } from "./journal.js";
import type { FileJournalOptions } from "./journal.js";
import { checkpointDataOf, serializeFileCheckpoint } from "./checkpoint-record.js";
import { deepFreeze } from "./deep-freeze.js";
import type { DeepReadonly } from "./deep-freeze.js";
import { CHECKPOINT_FILE, PROGRESS_FILE } from "./layout.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { fileOperationError } from "./boundary-error.js";
import { isFrameworkError } from "../types/errors.js";

export interface CreateFileJobArgs<S, C> extends FileJournalOptions {
  readonly directory: string;
  /** `{ state, context }` on a fresh run, or `{ resumed: checkpoint }` from `resumeFileJob`. */
  readonly initial: JobSeed<S, C>;
}

const fileJobBrand: unique symbol = Symbol("@fuguejs/framework/file-job");

/** File-backed adapter remains substitutable anywhere the kernel accepts `JobLike`. */
export interface FileJob<S, E = unknown, C = unknown> extends JobLike<S, E, C> {
  /**
   * Compile-time nominal marker only, never checked at runtime (unlike the
   * unforgeable `FileCheckpointCommit`): a plain `JobLike` cannot be passed
   * where a `FileJob` is required.
   */
  readonly [fileJobBrand]: true;
}

/** Recursively immutable view backed by the file job's deep-frozen data getter. */
export type FileJobSnapshot<S, C> = DeepReadonly<KernelCheckpoint<S, C>>;

/** `FileJob.data` typed with its recursive runtime immutability. */
export const readFileJobSnapshot = <S, E, C>(
  job: FileJob<S, E, C>,
): FileJobSnapshot<S, C> => job.data as FileJobSnapshot<S, C>;

/** Test-only seam pinning the snapshot freeze primitive directly. */
export { deepFreeze as __testDeepFreeze };

/**
 * The durable `JobLike` over a file journal. Factory rejections throw raw and
 * are wrapped by `createFileJob`; method failures are typed by each method.
 */
const createFileJobUnchecked = <S, C>(args: CreateFileJobArgs<S, C>): FileJob<S, unknown, C> => {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new TypeError("createFileJob arguments must be an object");
  }
  const directory = args.directory;
  const configuredNow = args.now;
  // The seed crosses the same lossless codec as updateData, so the snapshot is
  // rebuilt from canonical bytes and detached from caller-owned values.
  const seeded = parseJobSeed(args.initial);
  if (!seeded.ok) throw new TypeError(`createFileJob initial: ${seeded.error.message}`);
  const initialCommit = serializeFileCheckpoint(seeded.value);
  const initialSnapshot = checkpointDataOf(initialCommit);
  const journal = createFileJournal(
    directory,
    configuredNow !== undefined ? { now: configuredNow } : {},
  );

  // Advanced only after the projection is durably committed.
  let snapshot: KernelCheckpoint<S, C> = initialSnapshot;

  return {
    [fileJobBrand]: true,

    /** A deeply immutable clone per read. */
    get data(): KernelCheckpoint<S, C> {
      try {
        return deepFreeze(structuredClone(snapshot)) as KernelCheckpoint<S, C>;
      } catch (error) {
        // Name the FR-009 contract instead of leaking a raw DataCloneError.
        throw fileOperationError(
          "data",
          `run directory ${directory}`,
          `snapshot cannot be cloned — ${safeErrorMessage(error)} (FR-009: state/context must be losslessly serializable)`,
        );
      }
    },

    /**
     * Commit the checkpoint (FR-006), then advance the snapshot. A crash after
     * `appendEvent` and before this is the benign append-before-checkpoint
     * window (FR-004/FR-005).
     */
    async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
      try {
        if (typeof d !== "object" || d === null || Array.isArray(d)) {
          throw new TypeError("checkpoint data must be an object with state, context and transitions");
        }
        // Read each field once; an absent ordinal is refused by the codec.
        const captured: KernelCheckpoint<S, C> = { state: d.state, context: d.context, transitions: d.transitions };
        // Serialized before the first await, so later caller mutation cannot
        // affect the commit or the snapshot.
        const commit = serializeFileCheckpoint(captured);
        await journal.writeCheckpoint(commit);
        snapshot = checkpointDataOf(commit);
      } catch (error) {
        throw fileOperationError("updateData", join(directory, CHECKPOINT_FILE), error);
      }
    },

    async updateProgress(pct: number): Promise<void> {
      try {
        await journal.writeProgress(pct);
      } catch (error) {
        throw fileOperationError("updateProgress", join(directory, PROGRESS_FILE), error);
      }
    },

    async appendEvent(event: unknown, dedupKey?: string): Promise<void> {
      try {
        await journal.appendEvent(event, dedupKey);
      } catch (error) {
        // Already typed with this operation and location: re-wrapping would
        // double-nest the diagnostic. Only a raw throw is wrapped (ADR-0080).
        if (isFrameworkError(error)) throw error;
        throw fileOperationError("appendEvent", `run directory ${directory}`, error);
      }
    },
  };
};

/** Typed factory shell: construction never throws raw (ADR-0080). */
export const createFileJob = <S, C>(args: CreateFileJobArgs<S, C>): FileJob<S, unknown, C> => {
  try {
    return createFileJobUnchecked(args);
  } catch (error) {
    throw fileOperationError("createFileJob", "factory configuration", error);
  }
};
