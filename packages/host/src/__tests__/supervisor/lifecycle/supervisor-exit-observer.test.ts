/**
 * The harnesses' supervisor-exit observer (supervisor-exit-observer.ts): the
 * loop's restart and give-up lines yield their exit codes, and every other
 * warn or error is counted unexpected rather than mixed into the codes.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { supervisorExitLineOf, supervisorExitObserver } from "./supervisor-exit-observer.js";

const RESTART = "[thin-init] supervisor exited; restarting (workers preserved)";
const GIVE_UP = "[thin-init] supervisor crash-loop budget exhausted; exiting pod";

describe("supervisorExitLineOf", () => {
  it.each([
    ["warn", RESTART, { exitCode: 7, restartsInWindow: 1 }, { kind: "restart", exitCode: 7 }],
    ["warn", RESTART, { exitCode: null }, { kind: "restart", exitCode: null }],
    ["error", GIVE_UP, { exitCode: 143 }, { kind: "give-up", exitCode: 143 }],
  ] as const)("a %s %j line is the loop's own, carrying its exit code", (level, msg, data, line) => {
    expect(supervisorExitLineOf(level, msg, data)).toEqual(line);
  });

  it.each([
    ["warn", "[thin-init] pod shutdown: worker drain signals failed", { exitCode: 7 }],
    ["error", "[thin-init] supervisor exit status unaccounted; counting it as an abnormal exit", { pid: 9 }],
    ["error", RESTART, { exitCode: 7 }],
    ["warn", GIVE_UP, { exitCode: 7 }],
    ["warn", RESTART, { exitCode: "7" }],
    ["warn", RESTART, undefined],
  ] as const)("a %s %j line is unexpected", (level, msg, data) => {
    expect(supervisorExitLineOf(level, msg, data)).toEqual({ kind: "unexpected", level, msg, data });
  });
});

describe("supervisorExitObserver", () => {
  it("keeps the loop's exit codes in order and counts every other warn or error, echoing it", () => {
    const echoed = spyOn(console, "error").mockImplementation(() => {});
    try {
      const observer = supervisorExitObserver();
      observer.logger.warn(RESTART, { exitCode: 7 });
      observer.logger.warn("an unrelated warn", { exitCode: 3 });
      observer.logger.error("[thin-init] supervisor wait failed (not ECHILD)", { pid: 9 });
      observer.logger.error(GIVE_UP, { exitCode: 7 });
      observer.logger.info("supervisor exit collected by the PID-1 reaper", {});

      expect(observer.loopExitCodes()).toEqual([7, 7]);
      expect(observer.unexpectedLines()).toBe(2);
      expect(observer.reaperCollected()).toBe(1);
      expect(echoed).toHaveBeenCalledTimes(2);
    } finally {
      echoed.mockRestore();
    }
  });
});
