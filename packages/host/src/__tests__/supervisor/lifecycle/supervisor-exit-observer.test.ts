/**
 * The harnesses' supervisor-exit observer (supervisor-exit-observer.ts): the
 * loop's restart and give-up lines yield their exit codes, and every other
 * warn or error is counted unexpected rather than mixed into the codes.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { supervisorExitLineOf, supervisorExitObserver } from "./supervisor-exit-observer.js";

const RESTART = "supervisor-restarting";
const GIVE_UP = "supervisor-crash-loop";
/** A line's wording: free, so no row depends on it. */
const MSG = "any wording";

describe("supervisorExitLineOf", () => {
  it.each([
    ["warn", { event: RESTART, exitCode: 7, restartsInWindow: 1 }, { kind: "restart", exitCode: 7 }],
    ["warn", { event: RESTART, exitCode: null }, { kind: "restart", exitCode: null }],
    ["error", { event: GIVE_UP, exitCode: 143 }, { kind: "give-up", exitCode: 143 }],
  ] as const)("a %s line carrying %j is the loop's own, with its exit code", (level, data, line) => {
    expect(supervisorExitLineOf(level, MSG, data)).toEqual(line);
  });

  it.each([
    ["warn", { exitCode: 7 }],
    ["error", { pid: 9 }],
    ["error", { event: RESTART, exitCode: 7 }],
    ["warn", { event: GIVE_UP, exitCode: 7 }],
    ["warn", { event: RESTART, exitCode: "7" }],
    ["warn", { event: RESTART }],
    ["warn", undefined],
  ] as const)("a %s line carrying %j is unexpected", (level, data) => {
    expect(supervisorExitLineOf(level, MSG, data)).toEqual({ kind: "unexpected", level, msg: MSG, data });
  });
});

describe("supervisorExitObserver", () => {
  it("keeps the loop's exit codes in order and counts every other warn or error, echoing it", () => {
    const echoed = spyOn(console, "error").mockImplementation(() => {});
    try {
      const observer = supervisorExitObserver();
      observer.logger.warn(MSG, { event: RESTART, exitCode: 7 });
      observer.logger.warn("an unrelated warn", { exitCode: 3 });
      observer.logger.error("[thin-init] supervisor wait failed (not ECHILD)", { pid: 9 });
      observer.logger.error(MSG, { event: GIVE_UP, exitCode: 7 });
      observer.logger.info(MSG, { event: "supervisor-exit-reaped" });
      observer.logger.info(MSG, { event: "supervisor-exit-reaped" });
      observer.logger.info(MSG, {});

      expect(observer.loopExitCodes()).toEqual([7, 7]);
      expect(observer.unexpectedLines()).toBe(2);
      // Two reaped lines beside one other, so counting the wrong ones gives another number.
      expect(observer.reaperCollected()).toBe(2);
      expect(echoed).toHaveBeenCalledTimes(2);
    } finally {
      echoed.mockRestore();
    }
  });
});
