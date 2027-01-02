// createInMemoryJob — in-memory JobLike for tests and non-durable callers

import type { JobLike, KernelCheckpoint, RecordedEvent } from "../state-machine/types.js";
import { recordedEvent } from "../state-machine/recorded-event.js";
import { parseJobSeed, type JobSeed } from "../state-machine/job-seed.js";
import { parseCheckpointCommit } from "../state-machine/transition-ordinal.js";

export interface InMemoryJob<S, C> extends JobLike<S, unknown, C> {
  /** The appended events, for test assertions. */
  readonly events: readonly RecordedEvent<unknown>[];
  readonly progress: number;
}

export interface InMemoryJobOptions {
  /** Clock for `recordedAtMs`; defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * An in-memory JobLike for tests and one-shot runs. The seed is parsed like
 * the file adapter's (`parseJobSeed`) and the snapshot keeps the ordinal, so
 * successive runs continue from it. Throws a `TypeError` on a refused seed.
 */
export const createInMemoryJob = <S, C>(
  initial: JobSeed<S, C>,
  opts: InMemoryJobOptions = {},
): InMemoryJob<S, C> => {
  const seeded = parseJobSeed(initial);
  if (!seeded.ok) throw new TypeError(`createInMemoryJob initial: ${seeded.error.message}`);
  let snapshot: KernelCheckpoint<S, C> = seeded.value;
  const eventLog: RecordedEvent<unknown>[] = [];
  let currentProgress = 0;
  const now = opts.now ?? Date.now;
  // Every key seen is remembered. BullMQ checks only the newest entry; the two
  // differ only for a non-deterministic executor re-deriving A, B, A at one
  // ordinal (this drops the second A, BullMQ appends it). Pinned by
  // `job-like-conformance.test.ts`.
  const seenDedupKeys = new Set<string>();

  return {
    get data(): KernelCheckpoint<S, C> {
      return { ...snapshot };
    },

    async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
      // An absent or invalid ordinal is refused; the committed snapshot stays.
      const commit = parseCheckpointCommit(d);
      if (!commit.ok) throw new TypeError(`createInMemoryJob updateData: ${commit.error.message}`);
      snapshot = commit.value;
    },

    async updateProgress(pct: number): Promise<void> {
      currentProgress = pct;
    },

    async appendEvent(event: unknown, dedupKey?: string): Promise<void> {
      if (dedupKey !== undefined && seenDedupKeys.has(dedupKey)) return;
      eventLog.push(recordedEvent(now(), event));
      if (dedupKey !== undefined) seenDedupKeys.add(dedupKey);
    },

    get events(): readonly RecordedEvent<unknown>[] {
      return eventLog;
    },

    get progress(): number {
      return currentProgress;
    },
  };
};
