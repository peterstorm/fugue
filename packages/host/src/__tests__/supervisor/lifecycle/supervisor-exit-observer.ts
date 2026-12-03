/**
 * The one LogPort the lifecycle harnesses observe supervisor exits through.
 *
 * The adapter and the supervise loop report a supervisor's exit only in their
 * log lines, so this is the single place that knows those lines' wording and
 * shape: a change to either breaks this module's matchers, not two harnesses
 * that drifted apart.
 *
 *   - `reaperCollected`: how many supervisor exits the FFI reaper collected
 *     before Bun's own wait (the adapter's `collected-by-reaper` resolution);
 *   - `loopExitCodes`: the exit code the supervise loop saw on each cycle, from
 *     every warn (the restart log is the loop's only warn, so any other warn
 *     shows up here and fails an exact assertion) and from the give-up error.
 *
 * Any other error, and any warn that is not the restart log, is echoed to
 * stderr so the test running the harness can show it.
 */

import type { LogPort } from "../../../ports.js";

/** The adapter's info line for a supervisor exit the reaper collected (bun-init-process-adapter.ts). */
const REAPER_COLLECTED = "supervisor exit collected by the PID-1 reaper";
/** The supervise loop's warn line for a restart within budget (thin-init.ts). */
const RESTARTING = "supervisor exited; restarting";
/** The supervise loop's error line for a give-up (thin-init.ts). */
const CRASH_LOOP_GIVE_UP = "supervisor crash-loop budget exhausted";

export type SupervisorExitObserver = {
  readonly logger: LogPort;
  readonly reaperCollected: () => number;
  readonly loopExitCodes: () => readonly unknown[];
};

const echo = (msg: string, data: Record<string, unknown> | undefined): void => console.error(msg, JSON.stringify(data));

export const supervisorExitObserver = (): SupervisorExitObserver => {
  let reaperCollected = 0;
  const loopExitCodes: unknown[] = [];
  const logger: LogPort = {
    info: (msg) => {
      if (msg.includes(REAPER_COLLECTED)) reaperCollected += 1;
    },
    warn: (msg, data) => {
      loopExitCodes.push(data?.["exitCode"]);
      if (!msg.includes(RESTARTING)) echo(msg, data);
    },
    error: (msg, data) => {
      if (msg.includes(CRASH_LOOP_GIVE_UP)) loopExitCodes.push(data?.["exitCode"]);
      else echo(msg, data);
    },
  };
  return { logger, reaperCollected: () => reaperCollected, loopExitCodes: () => [...loopExitCodes] };
};
