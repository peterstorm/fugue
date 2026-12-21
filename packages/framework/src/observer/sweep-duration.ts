/**
 * The orphan-buffer sweep's timings, parsed at construction for every observer
 * that buffers a run until its `run-end`. A NaN or negative value would
 * silently disable eviction and leave orphaned runs in memory, so each timing
 * has its own parser and its own brand: a lifetime and an interval cannot be
 * swapped once parsed.
 */

/** How long an idle run buffer lives before eviction: positive and finite. */
export type BufferLifetimeMs = number & { readonly __brand: "BufferLifetimeMs" };

/** How often the orphan sweep runs: finite and non-negative; 0 means no timer. */
export type SweepIntervalMs = number & { readonly __brand: "SweepIntervalMs" };

/** Parse a buffer lifetime (`ttlMs`) for `owner`, refusing NaN, ±Infinity, negatives and 0. */
export const requireBufferLifetime = (owner: string, value: number): BufferLifetimeMs => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${owner} ttlMs must be a positive finite number of ms; got ${String(value)}`);
  }
  return value as BufferLifetimeMs;
};

/** Parse a sweep interval (`sweepIntervalMs`) for `owner`, refusing NaN, ±Infinity and negatives. */
export const requireSweepInterval = (owner: string, value: number): SweepIntervalMs => {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${owner} sweepIntervalMs must be a non-negative finite number of ms; got ${String(value)}`);
  }
  return value as SweepIntervalMs;
};
