import type { RunSummary } from "./run-summary.js";

export interface PersistencePolicy {
  shouldFlush(summary: RunSummary): boolean;
}

export function alwaysOn(): PersistencePolicy {
  return { shouldFlush: () => true };
}

export function errorOnly(): PersistencePolicy {
  return { shouldFlush: (s) => s.status === "error" };
}

/**
 * A run's position in [0, 1): a stable hash (32-bit FNV-1a) of its run id.
 * Pure — the same run id always lands on the same point — so every evaluation
 * of a {@link ratio} policy for one run agrees with every other.
 */
export const runSamplePoint = (runId: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < runId.length; i++) {
    hash ^= runId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x1_0000_0000;
};

/**
 * Keep a share `p` of runs. The decision is a pure function of the run id
 * ({@link runSamplePoint}), not a fresh random draw: the trace tail-sampler and
 * the `BufferedObserver` each evaluate the shared policy once per run, and two
 * independent draws would keep a run's spans while dropping its domain events
 * (or the reverse) — the orphaned events sharing one policy exists to prevent
 * (FR-021, SC-010). `sample` replaces the run-id hash, so tests can place a run
 * at a chosen point.
 *
 * Throws `RangeError` if `p` is not a finite number in `[0, 1]` — invalid
 * inputs (NaN, Infinity, negatives) used to produce a silently-broken
 * policy whose `shouldFlush` either never fired or fired every time, which
 * is much harder to diagnose than a constructor-time error.
 */
export function ratio(p: number, sample: (runId: string) => number = runSamplePoint): PersistencePolicy {
  if (!Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError(`ratio(p): p must be a finite number in [0, 1], got ${p}`);
  }
  return { shouldFlush: (s) => sample(s.runId) < p };
}

export function hadRetry(): PersistencePolicy {
  return { shouldFlush: (s) => s.retryCount > 0 };
}

export function anyOf(...policies: PersistencePolicy[]): PersistencePolicy {
  return { shouldFlush: (s) => policies.some((p) => p.shouldFlush(s)) };
}

export function allOf(...policies: PersistencePolicy[]): PersistencePolicy {
  return { shouldFlush: (s) => policies.every((p) => p.shouldFlush(s)) };
}

export function custom(
  fn: (summary: RunSummary) => boolean,
): PersistencePolicy {
  return { shouldFlush: fn };
}
