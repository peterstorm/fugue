/**
 * The log fields of a supervisor-exit line, and the PURE half of the reaper/owner race fix (supervisor-exit.ts): decoding a
 * raw wait status, classifying the owner's rejected wait, and attributing the
 * supervisor's exit to whichever waiter collected it. No processes, no fakes.
 */

import { describe, test, expect } from "bun:test";
import * as fc from "fast-check";
import {
  ABNORMAL_SUPERVISOR_EXIT,
  classifyOwnerWaitRejection,
  decodeWaitStatus,
  exitCodeOf,
  resolveSupervisorExit,
  supervisorExitCode,
  supervisorExitLog,
  type ChildTermination,
  type OwnerWaitOutcome,
} from "../../../supervisor/lifecycle/supervisor-exit.js";

/**
 * The kernel's encoding of a termination into a wait status — the MODEL the
 * decoder must invert (POSIX layout; independent of the decoder's bit masks):
 * an exit puts its code in the second byte; a signal death puts the signal in
 * the low 7 bits, optionally with the 0x80 core-dump flag.
 */
const kernelStatusOf = (t: { kind: "exited"; code: number } | { kind: "signaled"; signal: number; core: boolean }): number =>
  t.kind === "exited" ? t.code * 256 : t.signal + (t.core ? 128 : 0);

const exitCodeArb = fc.integer({ min: 0, max: 255 });
/** Real signal numbers: 1..126 (0 means "exited", 127 is the stopped marker). */
const signalArb = fc.integer({ min: 1, max: 126 });

describe("decodeWaitStatus (pure)", () => {
  test("concrete statuses: exit 0, exit 7, SIGTERM, SIGKILL with core flag, stopped", () => {
    expect(decodeWaitStatus(0)).toEqual({ kind: "exited", code: 0 });
    expect(decodeWaitStatus(7 << 8)).toEqual({ kind: "exited", code: 7 });
    expect(decodeWaitStatus(15)).toEqual({ kind: "signaled", signal: 15 });
    expect(decodeWaitStatus(9 | 0x80)).toEqual({ kind: "signaled", signal: 9 });
    expect(decodeWaitStatus((19 << 8) | 0x7f)).toEqual({ kind: "unrecognized", rawStatus: (19 << 8) | 0x7f });
    expect(decodeWaitStatus(0xffff)).toEqual({ kind: "unrecognized", rawStatus: 0xffff }); // continued
  });

  test("round trip: every exit code the kernel encodes decodes back to that exit", async () => {
    await fc.assert(
      fc.property(exitCodeArb, (code) => {
        expect(decodeWaitStatus(kernelStatusOf({ kind: "exited", code }))).toEqual({ kind: "exited", code });
      }),
    );
  });

  test("round trip: every signal death decodes back to its signal, core dump or not", async () => {
    await fc.assert(
      fc.property(signalArb, fc.boolean(), (signal, core) => {
        expect(decodeWaitStatus(kernelStatusOf({ kind: "signaled", signal, core }))).toEqual({ kind: "signaled", signal });
      }),
    );
  });
});

describe("exitCodeOf (pure — mirrors what Bun's proc.exited resolves)", () => {
  test("an exit is its code; a signal death is 128+signal (Bun resolves SIGTERM to 143); unrecognized is abnormal", () => {
    expect(exitCodeOf({ kind: "exited", code: 7 })).toBe(7);
    expect(exitCodeOf({ kind: "signaled", signal: 15 })).toBe(143);
    expect(exitCodeOf({ kind: "unrecognized", rawStatus: 0xffff })).toBe(ABNORMAL_SUPERVISOR_EXIT);
  });

  test("invariant: any 16-bit wait status maps to an exit code in [-1, 255] — the loop always gets a usable code", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff }), (raw) => {
        const code = exitCodeOf(decodeWaitStatus(raw));
        expect(code).toBeGreaterThanOrEqual(ABNORMAL_SUPERVISOR_EXIT);
        expect(code).toBeLessThanOrEqual(255);
      }),
    );
  });

  test("exit codes and signal deaths never collide: a signal death is always > 128", async () => {
    await fc.assert(
      fc.property(signalArb, fc.boolean(), (signal, core) => {
        expect(exitCodeOf(decodeWaitStatus(kernelStatusOf({ kind: "signaled", signal, core })))).toBeGreaterThan(128);
      }),
    );
  });
});

describe("classifyOwnerWaitRejection (pure)", () => {
  test("ECHILD means the pid was already reaped by another waiter", () => {
    expect(classifyOwnerWaitRejection("ECHILD", "ECHILD: unknown error, waitpid")).toEqual({ kind: "already-reaped" });
  });

  test("any other errno — or none at all — is a genuine wait failure carrying its diagnostic", () => {
    expect(classifyOwnerWaitRejection("EINTR", "interrupted")).toEqual({ kind: "wait-failed", diagnostic: "interrupted" });
    expect(classifyOwnerWaitRejection(undefined, "boom")).toEqual({ kind: "wait-failed", diagnostic: "boom" });
  });
});

describe("supervisorExitLog (pure)", () => {
  test("a line's fields are its event, then the data beside it", () => {
    expect(supervisorExitLog("supervisor-restarting", { exitCode: 7 })).toEqual({ event: "supervisor-restarting", exitCode: 7 });
  });

  test("data with an event of its own does not compile: an alert reads the event the line was logged as", () => {
    // @ts-expect-error — `event` is the line's own, not the data's
    const relabelled = () => supervisorExitLog("supervisor-restarting", { event: "supervisor-crash-loop", exitCode: 7 });
    expect(relabelled).toBeFunction();
  });
});

describe("resolveSupervisorExit (pure — who collected the supervisor?)", () => {
  const reapedExit7: ChildTermination = { kind: "exited", code: 7 };

  test("the owner resolved: its code stands (a reap record cannot exist then, and would not override it)", () => {
    expect(resolveSupervisorExit({ kind: "resolved", exitCode: 3 }, undefined)).toEqual({
      kind: "collected-by-owner",
      exitCode: 3,
    });
    expect(resolveSupervisorExit({ kind: "resolved", exitCode: null }, reapedExit7)).toEqual({
      kind: "collected-by-owner",
      exitCode: null,
    });
  });

  test("ECHILD for a pid the reaper recorded: already reaped by PID 1 — the recorded status is the exit", () => {
    const exit = resolveSupervisorExit({ kind: "already-reaped" }, reapedExit7);
    expect(exit).toEqual({ kind: "collected-by-reaper", termination: reapedExit7, ownerWait: { kind: "already-reaped" } });
    expect(supervisorExitCode(exit)).toBe(7);
    expect(supervisorExitCode(resolveSupervisorExit({ kind: "already-reaped" }, { kind: "signaled", signal: 15 }))).toBe(143);
  });

  test("ECHILD for a pid the reaper did NOT record: unaccounted — an abnormal exit, never a throw", () => {
    const exit = resolveSupervisorExit({ kind: "already-reaped" }, undefined);
    expect(exit).toEqual({ kind: "unaccounted", cause: { kind: "echild-without-reap-record" } });
    expect(supervisorExitCode(exit)).toBe(ABNORMAL_SUPERVISOR_EXIT);
  });

  test("a non-ECHILD wait failure with a reap record: the recorded status wins, the wait error rides beside it", () => {
    const exit = resolveSupervisorExit({ kind: "wait-failed", diagnostic: "EINVAL" }, reapedExit7);
    expect(exit).toEqual({
      kind: "collected-by-reaper",
      termination: reapedExit7,
      ownerWait: { kind: "wait-failed", diagnostic: "EINVAL" },
    });
    expect(supervisorExitCode(exit)).toBe(7);
  });

  test("a non-ECHILD wait failure with no reap record is unaccounted with its diagnostic", () => {
    const exit = resolveSupervisorExit({ kind: "wait-failed", diagnostic: "EINVAL" }, undefined);
    expect(exit).toEqual({ kind: "unaccounted", cause: { kind: "wait-failed", diagnostic: "EINVAL" } });
    expect(supervisorExitCode(exit)).toBe(ABNORMAL_SUPERVISOR_EXIT);
  });

  test("precedence: for ANY owner outcome and reap record, the code is the owner's resolved one, else the recorded one, else abnormal", async () => {
    const outcomeArb: fc.Arbitrary<OwnerWaitOutcome> = fc.oneof(
      fc.record({ kind: fc.constant("resolved" as const), exitCode: fc.option(exitCodeArb, { nil: null }) }),
      fc.constant({ kind: "already-reaped" as const }),
      fc.record({ kind: fc.constant("wait-failed" as const), diagnostic: fc.string() }),
    );
    const reapedArb = fc.option(
      fc.integer({ min: 0, max: 0xffff }).map((raw) => decodeWaitStatus(raw)),
      { nil: undefined },
    );
    await fc.assert(
      fc.property(outcomeArb, reapedArb, (outcome, reaped) => {
        // A reap record wins over ANY rejection of the owner's wait; only a
        // resolved owner wait outranks it (the reaper cannot have collected then).
        const expected =
          outcome.kind === "resolved" ? outcome.exitCode : reaped === undefined ? ABNORMAL_SUPERVISOR_EXIT : exitCodeOf(reaped);
        expect(supervisorExitCode(resolveSupervisorExit(outcome, reaped))).toBe(expected);
      }),
    );
  });
});
