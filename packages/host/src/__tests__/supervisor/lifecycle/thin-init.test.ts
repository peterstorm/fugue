/**
 * Tests for the thin-init PID 1 (thin-init.ts).
 *
 * The PURE restart-decision (decideSupervisorRestart) is unit-tested directly;
 * the supervise LOOP (runThinInit) is exercised with fully-faked process seams —
 * no real Bun.spawn — asserting it restarts the supervisor within budget,
 * preserves workers (reaps zombies, never kills), and gives up on a crash-loop.
 */

import { describe, test, expect } from "bun:test";
import { supervisorExitObserver } from "./supervisor-exit-observer.js";
import {
  decideSupervisorRestart,
  initialRestartBudget,
  runThinInit,
  type InitProcessPort,
} from "../../../supervisor/lifecycle/thin-init.js";

describe("decideSupervisorRestart (pure)", () => {
  test("restarts while budget remains", () => {
    const b0 = initialRestartBudget(3, 60_000, 0);
    const d1 = decideSupervisorRestart(b0, 1_000);
    expect(d1.action).toBe("restart");
    if (d1.action === "restart") expect(d1.budget.restartsInWindow).toBe(1);
  });

  test("gives up when the window budget is exhausted (crash-loop)", () => {
    let b = initialRestartBudget(2, 60_000, 0);
    b = (decideSupervisorRestart(b, 100) as { budget: typeof b }).budget; // 1
    b = (decideSupervisorRestart(b, 200) as { budget: typeof b }).budget; // 2
    const d = decideSupervisorRestart(b, 300); // 3rd within window → give-up
    expect(d.action).toBe("give-up");
    if (d.action === "give-up") expect(d.reason).toBe("crash-loop");
  });

  test("a slid window resets the counter", () => {
    let b = initialRestartBudget(1, 1_000, 0);
    b = (decideSupervisorRestart(b, 100) as { budget: typeof b }).budget; // restartsInWindow=1
    // Past the window → reset, restart allowed again.
    const d = decideSupervisorRestart(b, 5_000);
    expect(d.action).toBe("restart");
    if (d.action === "restart") {
      expect(d.budget.restartsInWindow).toBe(1);
      expect(d.budget.windowStartedAt).toBe(5_000);
    }
  });

  test("the exact window edge (now - windowStartedAt === windowMs) is a reset, not a give-up", () => {
    // The `>=` boundary: a restart landing PRECISELY on windowStartedAt + windowMs
    // opens a FRESH window rather than counting against the old one. Pins the
    // off-by-one-prone edge the comfortably-inside/comfortably-past cases above skip.
    const b = initialRestartBudget(1, 1_000, 0); // window [0, 1000)
    const d = decideSupervisorRestart(b, 1_000); // exactly at the edge
    expect(d.action).toBe("restart");
    if (d.action === "restart") {
      expect(d.budget.restartsInWindow).toBe(1);
      expect(d.budget.windowStartedAt).toBe(1_000);
    }
  });
});

describe("runThinInit (faked process seams)", () => {
  test("keeps respawning the supervisor until the crash-loop budget is exhausted; reaps zombies; never kills workers", async () => {
    let spawnCount = 0;
    let reapCount = 0;
    let killed = false; // there is no kill seam — assert no path tries to kill workers

    const proc: InitProcessPort = {
      spawnSupervisor: () => {
        spawnCount++;
        return { exited: Promise.resolve(1) }; // supervisor crashes immediately
      },
      reapZombies: () => { reapCount++; return "still-running"; },
      isTerminating: () => false,
      onSigchld: () => () => {},
    };

    // Budget: 2 restarts per window. Spawn #1 (initial) crashes → restart (1),
    // spawn #2 crashes → restart (2), spawn #3 crashes → budget exhausted → give-up.
    const result = await runThinInit(proc, { maxRestartsPerWindow: 2, windowMs: 60_000 }, () => 0);

    expect(result.stoppedReason).toBe("crash-loop");
    expect(spawnCount).toBe(3); // initial + 2 restarts
    expect(reapCount).toBeGreaterThanOrEqual(3); // reaped after each supervisor exit
    expect(killed).toBe(false);
  });

  test("does NOT own the SIGCHLD reaper lifecycle — only boundary-reaps (the always-on reaper is the binary's concern)", async () => {
    // Regression guard for the grace-window zombie gap: a loop-scoped reaper torn down
    // on give-up would stop reaping while PID 1 lives on through the shutdown grace
    // window. runThinInit must leave SIGCHLD ownership to the binary
    // (`installProcessLifetimeReaper`) and only reap at the per-supervisor-exit boundary.
    let sigchldCalls = 0;
    let reapCount = 0;
    const proc: InitProcessPort = {
      spawnSupervisor: () => ({ exited: Promise.resolve(1) }),
      reapZombies: () => { reapCount++; return "none-left"; },
      isTerminating: () => false,
      onSigchld: () => { sigchldCalls++; return () => {}; },
    };
    await runThinInit(proc, { maxRestartsPerWindow: 0, windowMs: 60_000 }, () => 0);
    expect(sigchldCalls).toBe(0); // never installs/uninstalls a loop-scoped reaper
    expect(reapCount).toBeGreaterThanOrEqual(1); // but still does the boundary reap
  });

  test("a supervisor exit during pod shutdown stops the loop: no restart, no restart or crash-loop log, orphans reaped", async () => {
    let terminating = false;
    let spawnCount = 0;
    let reapCount = 0;
    const logs: string[] = [];
    const log = (msg: string): void => { logs.push(msg); };
    const proc: InitProcessPort = {
      spawnSupervisor: () => {
        spawnCount++;
        terminating = true; // the signal lands while the supervisor runs
        return { exited: Promise.resolve(0) };
      },
      reapZombies: () => { reapCount++; return "none-left"; },
      isTerminating: () => terminating,
      onSigchld: () => () => {},
    };
    // A zero budget: without the shutdown check this exit would read as a crash loop.
    const result = await runThinInit(proc, { maxRestartsPerWindow: 0, windowMs: 60_000 }, () => 0, { info: log, warn: log, error: log });
    expect(result.stoppedReason).toBe("shutdown");
    expect(spawnCount).toBe(1);
    expect(reapCount).toBe(1);
    expect(logs).toEqual([]);
  });

  test.each([[1], [137], [null]])("a supervisor that exits with %p during pod shutdown is reported, not restarted", async (code) => {
    let terminating = false;
    const warnings: unknown[] = [];
    const proc: InitProcessPort = {
      spawnSupervisor: () => {
        terminating = true;
        return { exited: Promise.resolve(code) };
      },
      reapZombies: () => "none-left",
      isTerminating: () => terminating,
      onSigchld: () => () => {},
    };
    const logger = { info: () => {}, warn: (msg: string, data?: unknown) => { warnings.push([msg, data]); }, error: () => {} };
    expect(await runThinInit(proc, { maxRestartsPerWindow: 5, windowMs: 60_000 }, () => 0, logger)).toEqual({ stoppedReason: "shutdown" });
    expect(warnings).toEqual([["[thin-init] supervisor exited abnormally during pod shutdown", { event: "supervisor-shutdown-failed", exitCode: code }]]);
  });

  test("each restart and the give-up are logged as their supervisor-exit event, with the exit code the loop saw", async () => {
    const codes = [7, null, 143];
    const observer = supervisorExitObserver();
    const proc: InitProcessPort = {
      spawnSupervisor: () => ({ exited: Promise.resolve(codes.shift() ?? null) }),
      reapZombies: () => "none-left",
      isTerminating: () => false,
      onSigchld: () => () => {},
    };
    expect(await runThinInit(proc, { maxRestartsPerWindow: 2, windowMs: 60_000 }, () => 0, observer.logger)).toEqual({ stoppedReason: "crash-loop" });
    expect(observer.loopExitCodes()).toEqual([7, null, 143]);
    expect(observer.unexpectedLines()).toBe(0);
  });

  test("a shutdown that began before the loop never spawns a supervisor", async () => {
    const proc: InitProcessPort = {
      spawnSupervisor: () => { throw new Error("must not spawn during shutdown"); },
      reapZombies: () => "none-left",
      isTerminating: () => true,
      onSigchld: () => () => {},
    };
    expect(await runThinInit(proc, { maxRestartsPerWindow: 5, windowMs: 60_000 }, () => 0)).toEqual({ stoppedReason: "shutdown" });
  });
});
