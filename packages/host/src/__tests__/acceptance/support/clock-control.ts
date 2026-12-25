/** The process clock under a test's control, through setSystemTime. */

import { setSystemTime } from "bun:test";
import { addDuration, epochMsOf } from "../../../domain/duration.js";
import type { DurationMs, EpochMs } from "../../../domain/primitives.js";

/**
 * Wall-clock control through setSystemTime, so production clocks
 * (`() => epochMsOf(Date.now())`), jose's temporal checks and Redis TTLs in the
 * storage fake all read the same controlled instant. It writes the brands it
 * reads: an instant is set as the EpochMs `now` answers, and the clock advances
 * by a DurationMs, so a seconds value cannot pass where milliseconds are meant.
 */
export type ClockControl = {
  readonly now: () => EpochMs;
  readonly set: (at: EpochMs) => void;
  readonly advance: (by: DurationMs) => void;
  /** Back to the real wall clock. */
  readonly restore: () => void;
};

export const createClockControl = (): ClockControl => {
  const now = (): EpochMs => epochMsOf(Date.now());
  return {
    now,
    set: (at) => {
      setSystemTime(new Date(at));
    },
    advance: (by) => {
      setSystemTime(new Date(addDuration(now(), by)));
    },
    restore: () => {
      setSystemTime();
    },
  };
};
