// createInMemoryJob — in-memory JobLike for tests and non-durable callers
// Provides event-journal append and in-memory recorded-event storage

import type { JobLike, KernelCheckpoint, RecordedEvent } from "../state-machine/types.js";
import { parseJobSeed, type JobSeed } from "../state-machine/job-seed.js";
import { parseCheckpointCommit } from "../state-machine/transition-ordinal.js";

export interface InMemoryJob<S, C> extends JobLike<S, unknown, C> {
  /**
   * Exposed for test assertions. Each entry is a `RecordedEvent` envelope
   * with `recordedAtMs` (wall-clock at append time) and `event` (the raw
   * domain event the runner passed to `appendEvent`).
   */
  readonly events: readonly RecordedEvent<unknown>[];
  readonly progress: number;
}

export interface InMemoryJobOptions {
  /**
   * Wall-clock source. Injected for deterministic tests. Default `Date.now`.
   */
  readonly now?: () => number;
}

/**
 * Constructs an in-memory JobLike backed by a simple array event log and
 * mutable snapshot. Suitable for tests and one-shot (non-durable) runs.
 *
 * The seed is a `JobSeed`, parsed by the same rule as the file adapter's: a
 * fresh `{ state, context }` starts at the genesis transition ordinal, and
 * `{ resumed: checkpoint }` continues from the checkpoint's own ordinal,
 * which is required. The snapshot keeps the ordinal, so successive run calls
 * over the same job continue from it exactly as a durable adapter's resumed
 * slices do. Throws a `TypeError` on a seed the rule refuses.
 */
export const createInMemoryJob = <S, C>(
  initial: JobSeed<S, C>,
  opts: InMemoryJobOptions = {},
): InMemoryJob<S, C> => {
  const seeded = parseJobSeed(initial);
  if (!seeded.ok) throw new TypeError(`createInMemoryJob initial: ${seeded.error}`);
  let snapshot: KernelCheckpoint<S, C> = seeded.value;
  const eventLog: RecordedEvent<unknown>[] = [];
  let currentProgress = 0;
  const now = opts.now ?? Date.now;
  // Remember every key seen, so a transition re-derived after a crash between
  // appendEvent and updateData is dropped. Ordinal keys of distinct committed
  // transitions never collide, so a deterministic re-derivation only ever
  // repeats the NEWEST entry, which the BullMQ adapter's last-seen-only check
  // drops too. The two differ only for a non-deterministic executor that
  // re-derives a different event at the same ordinal across two crashes
  // (A, then B, then A again): this Set drops the second A, BullMQ (newest
  // entry B) appends it. `job-like-conformance.test.ts` pins the shared
  // contract and each adapter's declared side of that divergence.
  const seenDedupKeys = new Set<string>();

  return {
    get data(): KernelCheckpoint<S, C> {
      return { ...snapshot };
    },

    async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
      // The ordinal is parsed at this write boundary, as the seed's is: an
      // absent or invalid one is refused and the committed snapshot stays.
      const commit = parseCheckpointCommit(d);
      if (!commit.ok) throw new TypeError(`createInMemoryJob updateData: ${commit.error}`);
      snapshot = commit.value;
    },

    async updateProgress(pct: number): Promise<void> {
      currentProgress = pct;
    },

    async appendEvent(event: unknown, dedupKey?: string): Promise<void> {
      // Skip the append if this dedupKey was already observed — indicates the
      // runner re-derived the same transition (crash between appendEvent and
      // updateData).
      if (dedupKey !== undefined && seenDedupKeys.has(dedupKey)) return;
      eventLog.push({ recordedAtMs: now(), event });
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
