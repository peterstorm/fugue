// createInMemoryJob — in-memory JobLike for tests and non-durable callers
// Provides event-journal append and in-memory recorded-event storage

import type { JobLike, KernelCheckpoint, RecordedEvent } from "../state-machine/types.js";
import { GENESIS_TRANSITIONS, type TransitionOrdinal } from "../state-machine/transition-ordinal.js";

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
 * The seed of an in-memory job: a fresh run's `{ state, context }`, which
 * starts at the genesis transition ordinal, or a whole checkpoint.
 */
export type InMemoryJobSeed<S, C> = {
  readonly state: S;
  readonly context: C;
  readonly transitions?: TransitionOrdinal;
};

/**
 * Constructs an in-memory JobLike backed by a simple array event log and
 * mutable snapshot. Suitable for tests and one-shot (non-durable) runs. The
 * snapshot keeps the transition ordinal, so successive run calls over the
 * same job continue from it exactly as a durable adapter's resumed slices do.
 */
export const createInMemoryJob = <S, C>(
  initial: InMemoryJobSeed<S, C>,
  opts: InMemoryJobOptions = {},
): InMemoryJob<S, C> => {
  let snapshot: KernelCheckpoint<S, C> = {
    state: initial.state,
    context: initial.context,
    transitions: initial.transitions ?? GENESIS_TRANSITIONS,
  };
  const eventLog: RecordedEvent<unknown>[] = [];
  let currentProgress = 0;
  const now = opts.now ?? Date.now;
  // Track all seen dedupKeys so the runner can guarantee at-most-once delivery
  // when a transition is re-derived after a crash. A Set (not last-seen-only)
  // handles non-adjacent crash-resume scenarios where earlier events replay.
  const seenDedupKeys = new Set<string>();

  return {
    get data(): KernelCheckpoint<S, C> {
      return { ...snapshot };
    },

    async updateData(d: KernelCheckpoint<S, C>): Promise<void> {
      snapshot = { state: d.state, context: d.context, transitions: d.transitions };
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
