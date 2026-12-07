/**
 * The one LogPort the lifecycle harnesses observe supervisor exits through.
 *
 * The adapter and the supervise loop report a supervisor's exit only in their
 * log lines, so this is the single place that knows those lines' wording and
 * shape: a change to either breaks this module's parser, not two harnesses
 * that drifted apart.
 *
 * Every warn and error line is parsed once (`supervisorExitLineOf`) into what
 * it reports, so a line is either one the harness expects or counted against
 * it, never silently mixed into the expected ones:
 *
 *   - reaperCollected: how many supervisor exits the FFI reaper collected
 *     before Bun's own wait (the adapter's `collected-by-reaper` resolution);
 *   - loopExitCodes: the exit code the supervise loop saw on each cycle, from
 *     its restart warn and its give-up error (`null`: the supervisor's exit
 *     carried no code, as the port's `exited` allows);
 *   - unexpectedLines: every other warn or error, and a restart or give-up
 *     line whose exit code is not a code. A harness prints the count as
 *     `RESULT unexpected=N` and its test asserts it is 0, so an adapter error
 *     (an `unaccounted` exit, say) fails the run instead of passing beside the
 *     exit codes. Each one is also echoed to stderr, which the test's failure
 *     report shows.
 */

import type { LogPort } from "../../../ports.js";

/** The adapter's info line for a supervisor exit the reaper collected (bun-init-process-adapter.ts). */
const REAPER_COLLECTED = "supervisor exit collected by the PID-1 reaper";
/** The supervise loop's warn line for a restart within budget (thin-init.ts). */
const RESTARTING = "supervisor exited; restarting";
/** The supervise loop's error line for a give-up (thin-init.ts). */
const CRASH_LOOP_GIVE_UP = "supervisor crash-loop budget exhausted";

/** A supervisor's exit code as the port reports it: a code, or `null` for none. */
export type SupervisorExitCode = number | null;

/** What one warn or error line reports. */
export type SupervisorExitLine =
  | { readonly kind: "restart"; readonly exitCode: SupervisorExitCode }
  | { readonly kind: "give-up"; readonly exitCode: SupervisorExitCode }
  | { readonly kind: "unexpected"; readonly level: "warn" | "error"; readonly msg: string; readonly data: Record<string, unknown> | undefined };

const exitCodeOf = (data: Record<string, unknown> | undefined): SupervisorExitCode | undefined => {
  const code = data?.["exitCode"];
  return code === null || (typeof code === "number" && Number.isInteger(code)) ? code : undefined;
};

/** Parse a warn or error line: the loop's restart or give-up with its exit code, or an unexpected line. */
export const supervisorExitLineOf = (
  level: "warn" | "error",
  msg: string,
  data: Record<string, unknown> | undefined,
): SupervisorExitLine => {
  const kind = level === "warn" && msg.includes(RESTARTING) ? "restart" : level === "error" && msg.includes(CRASH_LOOP_GIVE_UP) ? "give-up" : undefined;
  const exitCode = exitCodeOf(data);
  return kind !== undefined && exitCode !== undefined ? { kind, exitCode } : { kind: "unexpected", level, msg, data };
};

export type SupervisorExitObserver = {
  readonly logger: LogPort;
  readonly reaperCollected: () => number;
  readonly loopExitCodes: () => readonly SupervisorExitCode[];
  readonly unexpectedLines: () => number;
};

export const supervisorExitObserver = (): SupervisorExitObserver => {
  let reaperCollected = 0;
  const lines: SupervisorExitLine[] = [];
  const observe = (level: "warn" | "error") => (msg: string, data?: Record<string, unknown>): void => {
    const line = supervisorExitLineOf(level, msg, data);
    lines.push(line);
    if (line.kind === "unexpected") console.error(`[${level}] ${msg}`, JSON.stringify(data));
  };
  const logger: LogPort = {
    info: (msg) => {
      if (msg.includes(REAPER_COLLECTED)) reaperCollected += 1;
    },
    warn: observe("warn"),
    error: observe("error"),
  };
  return {
    logger,
    reaperCollected: () => reaperCollected,
    loopExitCodes: () => lines.flatMap((line) => (line.kind === "unexpected" ? [] : [line.exitCode])),
    unexpectedLines: () => lines.filter((line) => line.kind === "unexpected").length,
  };
};
