/**
 * The orphan-buffer sweep's timings, parsed at construction for every observer
 * that buffers a run until its `run-end`. A buffer lifetime must be a positive
 * finite duration and a sweep interval a finite one (0 = no timer): a NaN or
 * negative value would silently disable eviction and leave orphaned runs in
 * memory.
 */
export const requireSweepDuration = (owner: string, name: string, value: number, allowZero: boolean): number => {
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    throw new RangeError(`${owner} ${name} must be a ${allowZero ? "non-negative" : "positive"} finite number of ms; got ${String(value)}`);
  }
  return value;
};
