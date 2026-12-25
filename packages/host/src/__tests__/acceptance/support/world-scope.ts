/** One testcase's worlds and clock: every world closed and the clock restored after it. */

import { afterEach } from "bun:test";
import { epochMsOf } from "../../../domain/duration.js";
import { createClockControl } from "./clock-control.js";
import type { ClockControl } from "./clock-control.js";
import type { EpochMs } from "../../../domain/primitives.js";

type Closable = { readonly close: () => Promise<void> };

/**
 * A testcase's teardown: close every world, each even when an earlier close
 * rejected, then restore the clock whatever happened, so no later testcase
 * inherits a frozen clock or a live queue worker. Every close failure is
 * reported: one is rethrown as it was, several together in one AggregateError.
 */
export const closeWorldsAndRestoreClock = async (worlds: readonly Closable[], clock: Pick<ClockControl, "restore"> | undefined): Promise<void> => {
  const failures: unknown[] = [];
  try {
    for (const world of worlds) {
      try {
        await world.close();
      } catch (e) {
        failures.push(e);
      }
    }
  } finally {
    clock?.restore();
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} worlds failed to close`);
};

/** Registers the afterEach that closes every tracked world and restores the clock; call once, at a test file's top level. */
export const useWorldScope = (): WorldScope => {
  const open: Closable[] = [];
  let clock: ClockAt | undefined;
  afterEach(async () => {
    const restoring = clock?.clock;
    clock = undefined;
    await closeWorldsAndRestoreClock(open.splice(0), restoring);
  });
  return {
    track: (world) => {
      open.push(world);
      return world;
    },
    // One controlled clock per testcase: a second call answers the first, which the teardown restores.
    controlClock: () => {
      if (clock !== undefined) return clock;
      const control = createClockControl();
      const t0 = epochMsOf(Math.floor(Date.now() / 1000) * 1000);
      control.set(t0);
      clock = { clock: control, t0 };
      return clock;
    },
  };
};

export type ClockAt = { readonly clock: ClockControl; readonly t0: EpochMs };

export type WorldScope = {
  /** Close `world` after the current testcase. */
  readonly track: <W extends { readonly close: () => Promise<void> }>(world: W) => W;
  /** The testcase's controlled clock, frozen at a whole second on the first call (a later call answers the same one); restored after it. */
  readonly controlClock: () => ClockAt;
};
