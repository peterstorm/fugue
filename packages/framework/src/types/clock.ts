// Clock capability — the injectable wall-clock source for nodes that declare
// `requires: ["clock"]`, so only such nodes can read time. It governs
// node-visible reads only: event and observer timestamps follow the runtime's
// separate `now` injection, so a test that needs both pinned wires both.

/** Wall-clock capability. */
export interface ClockCapability {
  readonly now: () => Date;
}

/** Production clock: the one sanctioned wall-clock read for nodes. */
export const systemClock: ClockCapability = {
  now: () => new Date(),
};

/**
 * Test clock pinned to a fixed instant. Each `now()` returns a fresh `Date`,
 * so a node mutating it cannot poison later readers.
 *
 * ```ts
 * const ctx = makeNodeContext({ runId, dagId, clock: fixedClock(new Date("2026-06-12T00:00:00Z")) });
 * ```
 */
export const fixedClock = (at: Date): ClockCapability => {
  const ms = at.getTime();
  return { now: () => new Date(ms) };
};

/**
 * The guard for every ms→Date clock site: a finite number inside the Date
 * range. A finite value outside it (e.g. `1e300`) makes an invalid `Date`
 * whose `toISOString()` throws and whose comparisons are `NaN`. Raw-ms sites
 * that never convert to `Date` check finiteness only (`clock-parity.test.ts`).
 * `typeof` first, so a non-number never reaches `new Date`'s coercion.
 */

export const isRepresentableTimestampMs = (ms: unknown): boolean =>
  typeof ms === "number" && Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime());
