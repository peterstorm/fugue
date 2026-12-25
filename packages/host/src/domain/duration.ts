/**
 * The only EpochMs and DurationMs builders and the only instant arithmetic of
 * the identity subsystem (CT-1). Pure: no clock is read here; a clock is a
 * `() => EpochMs` its caller builds with epochMsOf.
 *
 * Both brands are finite, non-negative numbers of ms. A value outside that
 * domain is a defect in the caller (a NaN from bad arithmetic, an overflow, a
 * negative span), never an expected outcome, so every builder throws a
 * RangeError rather than returning one. Arithmetic that would leave the domain
 * (an instant past Number.MAX_VALUE) re-enters through a builder and throws too.
 */

import type {
  AddDurationFn,
  DurationOfMsFn,
  DurationOfSecondsFn,
  EpochMsOfFn,
  RemainingUntilFn,
} from "./run-authority-contract.js";
import type { DurationMs, EpochMs } from "./primitives.js";

/** The identity subsystem's one ms-per-second factor, for conversions that cannot go through a builder here. */
export const MS_PER_SECOND = 1000;

/** The brands' shared invariant: finite and ≥ 0, else a defect named after its builder. */
const finiteNonNegative = (builder: string, value: number): number => {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${builder}: expected a finite number >= 0, got ${value}`);
  }
  return value;
};

export const epochMsOf: EpochMsOfFn = (ms) => finiteNonNegative("epochMsOf", ms) as EpochMs;

export const durationOfMs: DurationOfMsFn = (ms) => finiteNonNegative("durationOfMs", ms) as DurationMs;

export const durationOfSeconds: DurationOfSecondsFn = (seconds) =>
  durationOfMs(finiteNonNegative("durationOfSeconds", seconds) * MS_PER_SECOND);

export const addDuration: AddDurationFn = (at, duration) => epochMsOf(at + duration);

/** max(0, deadline − now): a passed deadline leaves no time, never negative time. */
export const remainingUntil: RemainingUntilFn = (deadline, now) => durationOfMs(Math.max(0, deadline - now));
