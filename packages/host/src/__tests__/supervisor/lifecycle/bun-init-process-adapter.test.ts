/**
 * Tests for the production thin-init wiring (AD-2):
 *   - PURE helpers (`parseThinInitEnv`, `muslArchName`, `libcCandidates`) — always.
 *   - The REAL `createBunInitProcessAdapter` behavior (spawn → exit code,
 *     beginTermination forwards a signal, onSigchld install/uninstall) — always.
 *   - The reaper/owner race: `OwnedChildExits` + `settleSupervisorExit` with plain
 *     fakes — always; and the REAL race forced deterministically in its own process
 *     via `init-owned-exit-harness.ts` — gated on `/proc` (Linux), no namespace needed.
 *   - End-to-end PID-1 reaping under a real PID namespace via `init-reap-harness.ts`
 *     — gated on `unshare` (skipped where PID namespaces are unavailable, e.g. some
 *     CI sandboxes); the harness asserts zero zombies + a non-hanging restart loop.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  muslArchName,
  libcCandidates,
  resolveReaper,
  drainReap,
  createReapFaultEscalation,
  broadcastSignalToWorkers,
  createBunInitProcessAdapter,
  createOwnedChildExits,
  settleSupervisorExit,
  type OwnedChildExits,
  type OwnedPid,
} from "../../../supervisor/lifecycle/bun-init-process-adapter.js";
import {
  parseThinInitEnv,
  createShutdownHandler,
  decidePostLoopExit,
  createGlobalErrorHandlers,
  installProcessLifetimeReaper,
} from "../../../main-thin-init.js";
import { runThinInit } from "../../../supervisor/lifecycle/thin-init.js";
import type { LogPort } from "../../../ports.js";
import { harnessReport, runHarness } from "./harness-run.js";
import { throwingLogger, withStderrCaptured } from "../../fixtures/stderr-capture.js";

const noopLogger: LogPort = { info: () => {}, warn: () => {}, error: () => {} };

/** A LogPort that records every call so tests can assert observability. */
interface CapturedLog {
  readonly level: "info" | "warn" | "error";
  readonly msg: string;
  readonly data?: Record<string, unknown>;
}

const capturingLogger = (): { logger: LogPort; logs: CapturedLog[] } => {
  const logs: CapturedLog[] = [];
  return {
    logs,
    logger: {
      info: (msg, data) => logs.push({ level: "info", msg, data }),
      warn: (msg, data) => logs.push({ level: "warn", msg, data }),
      error: (msg, data) => logs.push({ level: "error", msg, data }),
    },
  };
};

// ── Pure: parseThinInitEnv ──────────────────────────────────────────────────────

describe("parseThinInitEnv (pure)", () => {
  test("empty env → safe defaults without warnings", () => {
    expect(parseThinInitEnv({})).toEqual({
      maxRestartsPerWindow: 5,
      windowMs: 60_000,
      shutdownGraceMs: 10_000,
      warnings: [],
    });
  });

  test("valid overrides are honoured without warnings", () => {
    const cfg = parseThinInitEnv({
      THIN_INIT_MAX_SUPERVISOR_RESTARTS: "3",
      THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS: "30000",
      THIN_INIT_SHUTDOWN_GRACE_MS: "0",
    });
    expect(cfg).toEqual({
      maxRestartsPerWindow: 3,
      windowMs: 30_000,
      shutdownGraceMs: 0,
      warnings: [],
    });
  });

  test("invalid values fall back safely and return operator-visible warnings", () => {
    const cfg = parseThinInitEnv({
      THIN_INIT_MAX_SUPERVISOR_RESTARTS: "0", // below min 1
      THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS: "500", // below min 1000
      THIN_INIT_SHUTDOWN_GRACE_MS: "abc", // not a number
    });
    expect(cfg).toEqual({
      maxRestartsPerWindow: 5,
      windowMs: 60_000,
      shutdownGraceMs: 10_000,
      warnings: [
        { name: "THIN_INIT_MAX_SUPERVISOR_RESTARTS", raw: "0", fallback: 5, minimum: 1 },
        { name: "THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS", raw: "500", fallback: 60_000, minimum: 1000 },
        { name: "THIN_INIT_SHUTDOWN_GRACE_MS", raw: "abc", fallback: 10_000, minimum: 0 },
      ],
    });
    expect(Object.isFrozen(cfg.warnings)).toBe(true);
  });

  test("empty / whitespace-only values intentionally mean 'use the default' without warnings", () => {
    const cfg = parseThinInitEnv({
      THIN_INIT_MAX_SUPERVISOR_RESTARTS: "",
      THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS: "   ",
      THIN_INIT_SHUTDOWN_GRACE_MS: "", // must NOT become a 0ms drain window
    });
    expect(cfg).toEqual({
      maxRestartsPerWindow: 5,
      windowMs: 60_000,
      shutdownGraceMs: 10_000,
      warnings: [],
    });
  });

  test('a finite but non-integer value ("3.5") emits a warning instead of being silently truncated', () => {
    const cfg = parseThinInitEnv({ THIN_INIT_SHUTDOWN_GRACE_MS: "3.5" });
    expect(cfg.shutdownGraceMs).toBe(10_000);
    expect(cfg.warnings).toEqual([
      { name: "THIN_INIT_SHUTDOWN_GRACE_MS", raw: "3.5", fallback: 10_000, minimum: 0 },
    ]);
  });
});

// ── Pure: libc resolution candidates ────────────────────────────────────────────

describe("libc resolution (pure)", () => {
  test("muslArchName maps Node arch tokens to musl arch tokens", () => {
    expect(muslArchName("arm64")).toBe("aarch64");
    expect(muslArchName("x64")).toBe("x86_64");
    expect(muslArchName("riscv64")).toBe("riscv64"); // pass-through for unknowns
  });

  test("linux candidates put glibc first then musl variants (covers debian + alpine)", () => {
    const c = libcCandidates("linux", "x64");
    expect(c[0]).toBe("libc.so.6");
    expect(c).toContain("libc.musl-x86_64.so.1");
    expect(c).toContain("/lib/ld-musl-x86_64.so.1");
  });

  test("darwin candidates use libSystem (keeps local bun test working on macOS)", () => {
    expect(libcCandidates("darwin", "arm64")).toEqual([
      "libSystem.B.dylib",
      "/usr/lib/libSystem.B.dylib",
      "libc.dylib",
    ]);
  });
});

// ── resolveReaper: candidate resolution + fail-fast (injected loader) ────────────

describe("resolveReaper (candidate resolution + fail-fast)", () => {
  test("returns the first candidate that yields a reaper, stopping early", () => {
    const tried: string[] = [];
    const reap = resolveReaper(["a", "b", "c"], (c) => {
      tried.push(c);
      return c === "b"
        ? { kind: "loaded", reaper: () => {} }
        : { kind: "failed", diagnostic: `${c} unavailable` };
    });
    expect(typeof reap).toBe("function");
    expect(tried).toEqual(["a", "b"]); // stopped at the first success
  });

  test("throws fail-fast with every candidate's actionable failure cause", () => {
    expect(() => resolveReaper(["x.so", "y.so"], (candidate) => ({
      kind: "failed",
      diagnostic: candidate === "x.so" ? "ENOENT: library missing" : "symbol waitpid missing",
    }))).toThrow(/could not load a libc.*x\.so: ENOENT: library missing; y\.so: symbol waitpid missing/s);
  });

  test("resolves a REAL waitpid on this platform — the FFI binding is live, not a stub", () => {
    const reap = resolveReaper(libcCandidates(process.platform, process.arch));
    expect(typeof reap).toBe("function");
    expect(() => reap()).not.toThrow(); // callable against the real libc
  });
});

// ── drainReap: multi-reap drain loop + throw-safety (no real PID namespace) ──────

describe("drainReap (pure drain loop)", () => {
  test("drains a burst of coalesced exits, stopping when waitpid reports nothing left (r=0)", () => {
    // r>0 reaped a pid; r===0 children exist but none exited → stop. 2 reaps + stop.
    const results = [10, 11, 0];
    let i = 0;
    let calls = 0;
    drainReap(() => {
      calls++;
      return results[i++] ?? 0;
    });
    expect(calls).toBe(3); // 10 → reap, 11 → reap, 0 → stop
  });

  test("stops immediately on ECHILD (r<0 — no children)", () => {
    let calls = 0;
    drainReap(() => {
      calls++;
      return -1;
    });
    expect(calls).toBe(1);
  });

  test("a throw from the FFI call is CAUGHT — never escapes into the SIGCHLD handler / interval (would kill PID 1)", () => {
    let calls = 0;
    expect(() =>
      drainReap(() => {
        calls++;
        throw new Error("simulated ffi marshalling fault");
      }),
    ).not.toThrow();
    expect(calls).toBe(1); // faulted once, then ended the cycle (no infinite loop)
  });

  test("a fault signals onFault exactly once — the wiring can count and escalate (a broken seam is NOT invisible)", () => {
    let signals = 0;
    drainReap(
      () => {
        throw new Error("simulated ffi marshalling fault");
      },
      () => {
        signals++;
      },
    );
    expect(signals).toBe(1);
  });

  test("a clean drain signals onFault NOT at all", () => {
    let signals = 0;
    drainReap(() => 0, () => {
      signals++;
    });
    expect(signals).toBe(0);
  });
});

// ── createReapFaultEscalation: the broken-reaper observability policy ────────────

describe("createReapFaultEscalation (broken-seam escalation policy)", () => {
  test("the first fault logs at error level with faultCount=1", () => {
    const { logger, logs } = capturingLogger();
    const esc = createReapFaultEscalation(logger);
    esc.runCycle(() => esc.onFault());
    expect(logs).toHaveLength(1);
    expect(logs[0].level).toBe("error");
    expect(logs[0].msg).toContain("waitpid FFI fault");
    expect(logs[0].data).toMatchObject({ faultCount: 1 });
  });

  test("faults 2..9 of a run are throttled; the 10th consecutive fault logs again with faultCount=10", () => {
    const { logger, logs } = capturingLogger();
    const esc = createReapFaultEscalation(logger);
    for (let i = 0; i < 10; i++) esc.runCycle(() => esc.onFault());
    expect(logs).toHaveLength(2);
    expect(logs[0].data).toMatchObject({ faultCount: 1 });
    expect(logs[1].data).toMatchObject({ faultCount: 10 });
  });

  test("a fault-free cycle resets the counter — a later fault is the 'first' again (transient faults don't stay elevated)", () => {
    const { logger, logs } = capturingLogger();
    const esc = createReapFaultEscalation(logger);
    esc.runCycle(() => esc.onFault()); // fault 1 → logged
    esc.runCycle(() => {}); // healthy cycle → reset
    esc.runCycle(() => esc.onFault()); // fault 1 again → logged as faultCount=1
    expect(logs).toHaveLength(2);
    expect(logs[1].data).toMatchObject({ faultCount: 1 });
  });

  test("works without a logger (log port is optional at the PID-1 boundary)", () => {
    const esc = createReapFaultEscalation();
    expect(() => {
      esc.runCycle(() => esc.onFault());
    }).not.toThrow();
  });

  test("a throwing logger never escapes onFault: it runs in drainReap's catch, inside the SIGCHLD handler; each fault diagnostic reaches stderr", async () => {
    const esc = createReapFaultEscalation(throwingLogger);
    const { writes } = await withStderrCaptured(() => {
      expect(() => {
        for (let i = 0; i < 10; i++) esc.runCycle(() => esc.onFault());
      }).not.toThrow();
    });
    // The 1st and 10th consecutive faults are logged (see the throttling test above).
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain("waitpid FFI fault");
    expect(writes[0]).toContain("faultCount=1;");
    expect(writes[1]).toContain("waitpid FFI fault");
    expect(writes[1]).toContain("faultCount=10;");
  });
});

// ── broadcastSignalToWorkers: PID-1-only drain broadcast + observability ──────────

describe("broadcastSignalToWorkers (pod-shutdown worker drain)", () => {
  test("off PID 1 (selfPid !== 1) is a NO-OP — never enumerates or signals host processes", () => {
    let enumerated = false;
    const killed: number[] = [];
    const { logger, logs } = capturingLogger();
    broadcastSignalToWorkers("SIGTERM", {
      selfPid: 4242,
      enumerate: () => {
        enumerated = true;
        return [];
      },
      kill: (pid) => killed.push(pid),
      logger,
    });
    expect(enumerated).toBe(false);
    expect(killed).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("as PID 1: signals every numeric pid except self, skipping non-numeric entries, and logs a summary", () => {
    const killed: Array<{ pid: number; sig: string }> = [];
    const { logger, logs } = capturingLogger();
    broadcastSignalToWorkers("SIGTERM", {
      selfPid: 1,
      enumerate: () => ["1", "2", "3", "42", "cpuinfo", "self"],
      kill: (pid, sig) => killed.push({ pid, sig }),
      logger,
    });
    expect(killed).toEqual([
      { pid: 2, sig: "SIGTERM" },
      { pid: 3, sig: "SIGTERM" },
      { pid: 42, sig: "SIGTERM" },
    ]); // pid 1 (self) and non-numeric entries skipped
    const summary = logs.find((l) => l.level === "info");
    expect(summary?.data).toMatchObject({ sig: "SIGTERM", enumerated: 3, signalled: 3 });
  });

  test("a /proc enumeration failure is LOGGED at error (not swallowed) — a dropped broadcast must be diagnosable, since the grace timer then SIGKILLs workers", () => {
    const killed: number[] = [];
    const { logger, logs } = capturingLogger();
    broadcastSignalToWorkers("SIGTERM", {
      selfPid: 1,
      enumerate: () => {
        throw new Error("EACCES: /proc not readable");
      },
      kill: (pid) => killed.push(pid),
      logger,
    });
    expect(killed).toEqual([]); // could not enumerate → no workers signalled
    const errLog = logs.find((l) => l.level === "error");
    expect(errLog).toBeDefined();
    expect(errLog?.msg).toContain("cannot enumerate /proc");
    expect(errLog?.data).toMatchObject({ error: "EACCES: /proc not readable" });
  });

  test("signal failures retain each worker pid and errno while the broadcast continues", () => {
    const { logger, logs } = capturingLogger();
    broadcastSignalToWorkers("SIGINT", {
      selfPid: 1,
      enumerate: () => ["2", "3"],
      kill: (pid) => {
        throw new Error(pid === 2 ? "EPERM" : "EINVAL");
      },
      logger,
    });
    const warning = logs.find((l) => l.level === "warn");
    expect(warning?.data).toEqual({
      sig: "SIGINT",
      failures: [
        { pid: 2, error: "EPERM" },
        { pid: 3, error: "EINVAL" },
      ],
    });
    const summary = logs.find((l) => l.level === "info");
    expect(summary?.data).toMatchObject({ sig: "SIGINT", enumerated: 2, signalled: 0 });
  });

  test.each([
    ["an enumeration failure (error log)", () => { throw new Error("EACCES"); }, () => {}, ["cannot enumerate /proc"]],
    ["per-pid signal failures (warn log)", () => ["2", "3"], () => { throw new Error("EPERM"); }, ["worker drain signals failed", "broadcast drain signal to workers"]],
    ["a clean broadcast (info summary)", () => ["2", "3"], () => {}, ["broadcast drain signal to workers"]],
  ] as const)("a throwing logger never escapes the broadcast during termination, and each diagnostic reaches stderr: %s", async (_label, enumerate, kill, diagnostics) => {
    const { writes } = await withStderrCaptured(() => {
      expect(() =>
        broadcastSignalToWorkers("SIGTERM", { selfPid: 1, enumerate, kill, logger: throwingLogger }),
      ).not.toThrow();
    });
    expect(writes).toHaveLength(diagnostics.length);
    diagnostics.forEach((message, i) => expect(writes[i]).toContain(message));
  });

  test("a throwing logger does not stop the broadcast signalling every worker; its diagnostics reach stderr", async () => {
    const killed: number[] = [];
    const { writes } = await withStderrCaptured(() =>
      broadcastSignalToWorkers("SIGTERM", {
        selfPid: 1,
        enumerate: () => ["2", "3", "4"],
        kill: (pid) => {
          killed.push(pid);
          if (pid === 3) throw new Error("ESRCH");
        },
        logger: throwingLogger,
      }),
    );
    expect(killed).toEqual([2, 3, 4]);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain("worker drain signals failed");
    expect(writes[1]).toContain("broadcast drain signal to workers");
  });
});

// ── createShutdownHandler: grace sequencing (the path the unref bug regressed) ────

describe("createShutdownHandler (grace sequencing + idempotency)", () => {
  test("first signal forwards termination, then schedules exit(0) after the grace window (not immediately)", () => {
    let begun: string | undefined;
    let exitCode: number | undefined;
    let timerFn: (() => void) | undefined;
    let timerMs: number | undefined;
    const h = createShutdownHandler({
      beginTermination: (s) => { begun = s; },
      graceMs: 7000,
      logger: noopLogger,
      exit: (c) => { exitCode = c; },
      setGraceTimer: (fn, ms) => { timerFn = fn; timerMs = ms; },
    });
    h.onSignal("SIGTERM");
    expect(begun).toBe("SIGTERM");
    expect(h.isTerminated()).toBe(true);
    expect(timerMs).toBe(7000);
    expect(exitCode).toBeUndefined(); // exit ONLY when the grace timer fires
    timerFn?.();
    expect(exitCode).toBe(0);
  });

  test("repeated signals are idempotent — the grace timer is never re-armed", () => {
    let beginCount = 0;
    let timerCount = 0;
    const h = createShutdownHandler({
      beginTermination: () => { beginCount++; },
      graceMs: 1000,
      logger: noopLogger,
      exit: () => {},
      setGraceTimer: () => { timerCount++; },
    });
    h.onSignal("SIGTERM");
    h.onSignal("SIGTERM");
    h.onSignal("SIGINT");
    expect(beginCount).toBe(1);
    expect(timerCount).toBe(1);
  });

  test("decidePostLoopExit defers to the grace timer during shutdown (give-up must not SIGKILL draining workers)", () => {
    // A pod SIGTERM can drive the supervise loop to give-up; PID 1 must then defer
    // to the already-armed grace timer, NOT exit immediately.
    expect(decidePostLoopExit(true)).toBe("defer-to-grace-timer");
    // A genuine crash-loop give-up (no shutdown) exits non-zero for orchestrator backoff.
    expect(decidePostLoopExit(false)).toBe("crash-loop-exit");
  });
});

// ── createGlobalErrorHandlers: PID-1 survive-don't-exit nets ─────────────────────

describe("createGlobalErrorHandlers (PID 1 survives stray async faults)", () => {
  test("uncaughtException is LOGGED at error with message + stack — and the handler has no way to exit", () => {
    const { logger, logs } = capturingLogger();
    const h = createGlobalErrorHandlers(logger);
    const boom = new Error("stray throw from a timer callback");
    h.onUncaughtException(boom);
    const errLog = logs.find((l) => l.level === "error");
    expect(errLog?.msg).toContain("uncaught exception");
    expect(errLog?.msg).toContain("PID 1 surviving");
    expect(errLog?.data).toMatchObject({ error: "stray throw from a timer callback" });
    expect(typeof errLog?.data?.stack).toBe("string");
    // Structural survival: the handler returns normally (no throw, no exit seam to call).
  });

  test("unhandledRejection is LOGGED at error; a non-Error reason is stringified, not dropped", () => {
    const { logger, logs } = capturingLogger();
    const h = createGlobalErrorHandlers(logger);
    h.onUnhandledRejection("plain string rejection");
    const errLog = logs.find((l) => l.level === "error");
    expect(errLog?.msg).toContain("unhandled rejection");
    expect(errLog?.data).toMatchObject({ reason: "plain string rejection", stack: undefined });
  });

  test("both handlers return normally (never throw) so a faulty fault-handler can't itself crash PID 1", () => {
    const { logger } = capturingLogger();
    const h = createGlobalErrorHandlers(logger);
    expect(() => h.onUncaughtException(null)).not.toThrow();
    expect(() => h.onUnhandledRejection(undefined)).not.toThrow();
  });
});

// ── installProcessLifetimeReaper: always-on PID-1 reaper (never uninstalled) ──────

describe("installProcessLifetimeReaper (process-lifetime reaper)", () => {
  test("installs a SIGCHLD handler that drives reapZombies and DISCARDS the uninstaller (survives the parked loop + grace window)", () => {
    let installed = 0;
    let uninstalled = 0;
    let reaped = 0;
    let driver: (() => void) | undefined;
    installProcessLifetimeReaper({
      onSigchld: (handler) => {
        installed++;
        driver = handler; // capture the installed handler to prove it reaps
        return () => { uninstalled++; };
      },
      reapZombies: () => { reaped++; },
    });
    expect(installed).toBe(1);
    expect(uninstalled).toBe(0); // structural: the uninstaller is deliberately never called
    driver?.();
    expect(reaped).toBe(1); // the installed handler drives reapZombies
  });
});

// ── Real adapter behavior (spawns real `bun run` subprocesses) ───────────────────

describe("createBunInitProcessAdapter (real spawn/exit/terminate)", () => {
  let dir: string;
  let fakeExit7: string;
  let fakeSleep: string;
  let fakeSigterm: string;
  let sigtermReady: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "thininit-adapter-"));
    fakeExit7 = join(dir, "exit7.ts");
    fakeSleep = join(dir, "sleep.ts");
    fakeSigterm = join(dir, "sigterm.ts");
    sigtermReady = join(dir, "sigterm-ready");
    writeFileSync(fakeExit7, `process.exit(7);\n`);
    // Long-lived, NO SIGTERM handler → default disposition terminates it on signal.
    writeFileSync(fakeSleep, `await Bun.sleep(60000); process.exit(0);\n`);
    // Long-lived WITH a SIGTERM handler that exits 42 — proves the signal was
    // actually DELIVERED + handled (not merely that the process died somehow). It
    // writes a ready-marker AFTER installing the handler so the test only signals
    // once the handler is in place (else SIGTERM hits the default disposition → 143).
    writeFileSync(
      fakeSigterm,
      `process.on("SIGTERM", () => process.exit(42)); await Bun.write(${JSON.stringify(sigtermReady)}, "1"); await Bun.sleep(60000);\n`,
    );
  });

  const waitForFile = async (path: string, timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(path)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
      await Bun.sleep(20);
    }
  };

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("spawnSupervisor spawns the entry and resolves its real exit code", async () => {
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7 });
    const code = await adapter.spawnSupervisor().exited;
    expect(code).toBe(7);
  });

  test("reapZombies is callable without throwing (libc waitpid resolved at construction)", () => {
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7 });
    expect(() => adapter.reapZombies()).not.toThrow();
  });

  test("onSigchld installs a SIGCHLD listener AND a safety-net interval; the uninstaller removes both", async () => {
    const before = process.listenerCount("SIGCHLD");
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7, reapIntervalMs: 20 });
    let calls = 0;
    const uninstall = adapter.onSigchld(() => { calls++; });
    expect(process.listenerCount("SIGCHLD")).toBe(before + 1);
    await Bun.sleep(80);
    expect(calls).toBeGreaterThan(0); // the safety-net interval drove the handler
    const atUninstall = calls;
    uninstall();
    expect(process.listenerCount("SIGCHLD")).toBe(before); // listener removed
    await Bun.sleep(60);
    expect(calls).toBe(atUninstall); // interval cleared — no further calls
  }, 10_000);

  test("a real delivered SIGCHLD drives the reaper (the SIGNAL path, with the safety-net interval disabled)", async () => {
    // The test above proves the interval safety net; this isolates the SIGNAL path —
    // a huge reapIntervalMs ensures ONLY a delivered SIGCHLD (not the timer) can fire
    // the handler. This is the primary reaping trigger in production.
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7, reapIntervalMs: 10_000_000 });
    let calls = 0;
    const uninstall = adapter.onSigchld(() => { calls++; });
    try {
      process.kill(process.pid, "SIGCHLD"); // deliver a real SIGCHLD to ourselves
      // Signal delivery to the JS listener is async — poll briefly rather than guess a sleep.
      const deadline = Date.now() + 500;
      while (calls === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(calls).toBeGreaterThan(0);
    } finally {
      uninstall();
    }
  }, 10_000);

  test("beginTermination forwards SIGTERM to the current supervisor — it is DELIVERED + handled", async () => {
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeSigterm });
    const exited = adapter.spawnSupervisor().exited;
    await waitForFile(sigtermReady); // child has installed its SIGTERM handler
    adapter.beginTermination("SIGTERM");
    // The fake's SIGTERM handler exits 42 — observing 42 proves the signal landed
    // (not merely that the process died via default disposition → 143), without hang.
    expect(await exited).toBe(42);
  }, 10_000);

  test("beginTermination after the child already exited does not throw (ESRCH swallowed)", async () => {
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7 });
    await adapter.spawnSupervisor().exited; // child is already gone
    expect(() => adapter.beginTermination("SIGTERM")).not.toThrow();
  });

  test("beginTermination with no prior spawnSupervisor does not throw (currentPid undefined; no broadcast off PID 1)", () => {
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7 });
    // Test runner is NOT pid 1, so the worker broadcast is correctly skipped — this
    // must never enumerate + signal host processes.
    expect(() => adapter.beginTermination("SIGTERM")).not.toThrow();
  });

  test("a non-ESRCH supervisor signal failure is observable without escaping shutdown", () => {
    const { logger, logs } = capturingLogger();
    const failure = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const adapter = createBunInitProcessAdapter({
      supervisorEntry: "/irrelevant/main-supervisor.ts",
      spawn: () => ({ pid: 4242, exited: new Promise<number | null>(() => {}) }),
      kill: () => { throw failure; },
    }, logger);
    adapter.spawnSupervisor();

    expect(() => adapter.beginTermination("SIGTERM")).not.toThrow();
    const signalFailure = logs.find((log) => log.msg.includes("failed to signal supervisor"));
    expect(signalFailure).toMatchObject({
      level: "error",
      data: { pid: 4242, sig: "SIGTERM", code: "EPERM", error: "operation not permitted" },
    });
  });

  test("with no logger, a supervisor signal failure still reaches stderr with its pid (off PID 1 the only drain signal)", async () => {
    const failure = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const adapter = createBunInitProcessAdapter({
      supervisorEntry: "/irrelevant/main-supervisor.ts",
      spawn: () => ({ pid: 4242, exited: new Promise<number | null>(() => {}) }),
      kill: () => { throw failure; },
    });
    adapter.spawnSupervisor();

    const { writes } = await withStderrCaptured(() => {
      expect(() => adapter.beginTermination("SIGTERM")).not.toThrow();
    });
    const line = writes.find((w) => w.includes("failed to signal supervisor during termination"));
    expect(line).toBeDefined();
    expect(line).toContain('"pid":4242');
    expect(line).toContain('"code":"EPERM"');
  });

  test("a throwing logger on a supervisor signal failure never escapes shutdown", async () => {
    const adapter = createBunInitProcessAdapter({
      supervisorEntry: "/irrelevant/main-supervisor.ts",
      spawn: () => ({ pid: 4242, exited: new Promise<number | null>(() => {}) }),
      kill: () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); },
    }, throwingLogger);

    await withStderrCaptured(() => {
      adapter.spawnSupervisor();
      expect(() => adapter.beginTermination("SIGTERM")).not.toThrow();
    });
  });

  test("ESRCH from supervisor signalling is the silent already-exited case", () => {
    const { logger, logs } = capturingLogger();
    const adapter = createBunInitProcessAdapter({
      supervisorEntry: "/irrelevant/main-supervisor.ts",
      spawn: () => ({ pid: 4242, exited: new Promise<number | null>(() => {}) }),
      kill: () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); },
    }, logger);
    adapter.spawnSupervisor();

    expect(() => adapter.beginTermination("SIGINT")).not.toThrow();
    expect(logs.some((log) => log.msg.includes("failed to signal supervisor"))).toBe(false);
  });

  test("after beginTermination, spawnSupervisor PARKS instead of respawning (no shutdown spawn-storm)", async () => {
    const adapter = createBunInitProcessAdapter({ supervisorEntry: fakeExit7 });
    adapter.beginTermination("SIGTERM");
    const parked = adapter.spawnSupervisor().exited;
    const race = await Promise.race([
      parked.then(() => "resolved"),
      new Promise((r) => setTimeout(() => r("parked"), 300)),
    ]);
    expect(race).toBe("parked");
  });
});

// ── Fork-failure resilience: a synchronous spawn throw must NOT crash PID 1 ───────

describe("createBunInitProcessAdapter (fork-failure resilience)", () => {
  test("a synchronous spawn throw (EAGAIN/ENOMEM) becomes a -1 synthetic exit — the crash-loop budget governs, PID 1 does NOT crash", async () => {
    const { logger, logs } = capturingLogger();
    const adapter = createBunInitProcessAdapter(
      {
        supervisorEntry: "/irrelevant/main-supervisor.ts",
        spawn: () => {
          const e: NodeJS.ErrnoException = new Error("spawn EAGAIN");
          e.code = "EAGAIN";
          throw e;
        },
      },
      logger,
    );
    // MUST NOT throw: a throw would escape runThinInit → main().catch → process.exit(1),
    // tearing down the PID namespace and SIGKILLing every live worker with no drain.
    // Instead it resolves a synthetic crash exit so `decideSupervisorRestart` retries /
    // gives up cleanly within the budget.
    const code = await adapter.spawnSupervisor().exited;
    expect(code).toBe(-1);
    const errLog = logs.find((l) => l.level === "error");
    expect(errLog?.msg).toContain("supervisor spawn failed");
    expect(errLog?.data).toMatchObject({ error: "spawn EAGAIN", supervisorEntry: "/irrelevant/main-supervisor.ts" });
  });

  test("a spawn throw whose value cannot be stringified is still a -1 synthetic exit, logged — describing it never crashes PID 1", async () => {
    const { logger, logs } = capturingLogger();
    const unprintable = Object.assign(Object.create(null), {
      [Symbol.toPrimitive]: () => {
        throw new Error("toPrimitive refused");
      },
    });
    const adapter = createBunInitProcessAdapter(
      {
        supervisorEntry: "/irrelevant/main-supervisor.ts",
        spawn: () => {
          throw unprintable;
        },
      },
      logger,
    );
    expect(await adapter.spawnSupervisor().exited).toBe(-1);
    const errLog = logs.find((l) => l.level === "error");
    expect(errLog?.msg).toContain("supervisor spawn failed");
    expect(typeof errLog?.data?.["error"]).toBe("string");
  });

  test("after a spawn failure the adapter stays in a safe state — beginTermination forwards no stale pid and does not throw", async () => {
    const adapter = createBunInitProcessAdapter({
      supervisorEntry: "/irrelevant/main-supervisor.ts",
      spawn: () => {
        throw new Error("ENOMEM: cannot fork");
      },
    });
    expect(await adapter.spawnSupervisor().exited).toBe(-1); // currentPid stays undefined
    // No current supervisor pid → nothing to forward; the test runner is not PID 1 so
    // the worker broadcast is skipped. The guard must never throw or signal a stale pid.
    expect(() => adapter.beginTermination("SIGTERM")).not.toThrow();
  });

  test("a logger that throws on every call never turns a started supervisor into a non-start: its real exit code is answered, nothing thrown, the spawn line on stderr", async () => {
    const adapter = createBunInitProcessAdapter(
      { supervisorEntry: "/irrelevant/main-supervisor.ts", spawn: () => ({ pid: 4243, exited: Promise.resolve(7) }) },
      throwingLogger,
    );
    const { result: exitCode, writes } = await withStderrCaptured(async () => {
      let spawned: ReturnType<typeof adapter.spawnSupervisor> | undefined;
      expect(() => { spawned = adapter.spawnSupervisor(); }).not.toThrow();
      return spawned?.exited;
    });
    expect(exitCode).toBe(7);
    expect(writes).toEqual([
      "[host diagnostic fallback] info [thin-init] supervisor spawned; pid=4243; loggerError=logger info down",
    ]);
  });

  test("a throwing spawn log never strands the supervisor's pid claim: a later supervisor reusing the pid is claimed afresh", async () => {
    const errors: CapturedLog[] = [];
    const infoThrows: LogPort = {
      info: () => { throw new Error("logger info down"); },
      warn: () => {},
      error: (msg, data) => { errors.push({ level: "error", msg, data }); },
    };
    const adapter = createBunInitProcessAdapter(
      { supervisorEntry: "/irrelevant/main-supervisor.ts", spawn: () => ({ pid: 4244, exited: Promise.resolve(0) }) },
      infoThrows,
    );
    const { result: exitCodes, writes } = await withStderrCaptured(async () => {
      const first = await adapter.spawnSupervisor().exited;
      // The kernel reuses the pid for the next supervisor: the first claim was released on settle.
      const second = await adapter.spawnSupervisor().exited;
      return [first, second];
    });
    expect(exitCodes).toEqual([0, 0]);
    expect(errors).toEqual([]);
    const spawnLine = "[host diagnostic fallback] info [thin-init] supervisor spawned; pid=4244; loggerError=logger info down";
    expect(writes).toEqual([spawnLine, spawnLine]);
  });

  test("a persistent spawn failure drives the supervise loop to a clean crash-loop give-up (never hangs, never throws)", async () => {
    // INTEGRATION: the adapter's -1 synthetic exit must compose with runThinInit's
    // pure budget so a node that can NEVER fork ends the pod cleanly (give-up) rather
    // than hanging or crashing PID 1.
    const adapter = createBunInitProcessAdapter({
      supervisorEntry: "/irrelevant/main-supervisor.ts",
      spawn: () => {
        throw new Error("spawn EAGAIN");
      },
    });
    const result = await runThinInit(
      adapter,
      { maxRestartsPerWindow: 3, windowMs: 60_000 },
      () => 1000, // frozen clock → all retries fall inside one window, budget exhausts
      noopLogger,
    );
    expect(result.stoppedReason).toBe("crash-loop");
  }, 10_000);
});

// ── The reaper/owner race: who collected the supervisor? ─────────────────────────

/** A Bun-style `exited` rejection: the owner's waitpid saw `code`. */
const waitRejection = (code: string): Error => Object.assign(new Error(`${code}: unknown error, waitpid`), { code });

/** Claim `pid`, failing the test unless the claim was granted; answers the owned-pid token. */
const claimed = (owned: OwnedChildExits, pid: number): OwnedPid => {
  const claim = owned.claim(pid);
  if (claim.kind !== "claimed") throw new Error(`expected pid ${pid} to be claimable, got ${claim.kind}`);
  return claim.pid;
};

describe("OwnedChildExits (the reaper's record for Bun-owned pids)", () => {
  test("records the reaped status of a CLAIMED pid and hands it back exactly once on release", () => {
    const owned = createOwnedChildExits();
    const token = claimed(owned, 100);
    owned.record(100, 7 << 8);
    expect(owned.release(token)).toEqual({ kind: "reaped", termination: { kind: "exited", code: 7 } });
    expect(owned.release(token)).toEqual({ kind: "not-claimed" }); // released: the record is bounded, never replayed
  });

  test("ignores a reaped pid nobody claimed (a re-parented worker) — the record never grows for orphans", () => {
    const owned = createOwnedChildExits();
    owned.record(200, 0);
    owned.record(200, 0);
    const token = claimed(owned, 200); // a later claim of a reused pid starts clean: nothing was stored for the orphan
    expect(owned.release(token)).toEqual({ kind: "pending" });
  });

  test("a claimed pid the reaper never collected releases as pending (the owner collected it)", () => {
    const owned = createOwnedChildExits();
    expect(owned.release(claimed(owned, 300))).toEqual({ kind: "pending" });
  });

  test("a pid already claimed is refused, so a second claim can never reset a recorded status to pending", () => {
    const owned = createOwnedChildExits();
    const first = claimed(owned, 400);
    owned.record(400, 7 << 8);
    expect(owned.claim(400)).toEqual({ kind: "already-claimed", pid: 400 });
    expect(owned.release(first)).toEqual({ kind: "reaped", termination: { kind: "exited", code: 7 } });
    // Once released, the pid may be claimed afresh (the kernel can reuse it).
    expect(owned.claim(400).kind).toBe("claimed");
  });
});

describe("settleSupervisorExit (never rejects; recovers a reaper-collected status)", () => {
  test("the owner resolved: that code, no reconciliation log", async () => {
    const { logger, logs } = capturingLogger();
    const owned = createOwnedChildExits();
    expect(await settleSupervisorExit(Promise.resolve(3), owned.claim(41), owned, logger)).toBe(3);
    expect(logs).toEqual([]);
  });

  test("ECHILD for a pid the reaper collected: resolves the RECORDED exit code (the race the flake hit)", async () => {
    const { logger, logs } = capturingLogger();
    const owned = createOwnedChildExits();
    const claim = owned.claim(42);
    owned.record(42, 7 << 8); // the SIGCHLD reaper's waitpid(-1) won
    expect(await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), claim, owned, logger)).toBe(7);
    expect(logs).toEqual([
      {
        level: "info",
        msg: "[thin-init] supervisor exit collected by the PID-1 reaper; status recovered from its reap record",
        data: { pid: 42, exitCode: 7, termination: { kind: "exited", code: 7 } },
      },
    ]);
    expect(owned.claim(42).kind).toBe("claimed"); // the claim was released on settle, so the pid is free again
  });

  test("a signal death the reaper collected resolves 128+signal, exactly as Bun would have", async () => {
    const owned = createOwnedChildExits();
    const claim = owned.claim(43);
    owned.record(43, 15); // SIGTERM
    expect(await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), claim, owned)).toBe(143);
  });

  test("ECHILD with no reap record is an abnormal exit (-1), logged at error — never a rejection", async () => {
    const { logger, logs } = capturingLogger();
    const owned = createOwnedChildExits();
    expect(await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), owned.claim(44), owned, logger)).toBe(-1);
    expect(logs).toEqual([
      {
        level: "error",
        msg: "[thin-init] supervisor exit status unaccounted; counting it as an abnormal exit",
        data: { pid: 44, cause: { kind: "echild-without-reap-record" }, claim: "pending" },
      },
    ]);
  });

  test("ECHILD for a supervisor with no pid is unaccounted with its claim not-claimed, never a rejection", async () => {
    const { logger, logs } = capturingLogger();
    expect(await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), undefined, createOwnedChildExits(), logger)).toBe(-1);
    expect(logs[0]?.data).toEqual({ pid: undefined, cause: { kind: "echild-without-reap-record" }, claim: "not-claimed" });
  });

  test("a supervisor pid refused as already claimed settles unowned: no other owner's record is consumed", async () => {
    const { logger, logs } = capturingLogger();
    const owned = createOwnedChildExits();
    const first = owned.claim(47);
    owned.record(47, 7 << 8);
    expect(await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), owned.claim(47), owned, logger)).toBe(-1);
    expect(logs[0]?.data).toEqual({ pid: 47, cause: { kind: "echild-without-reap-record" }, claim: "not-claimed" });
    expect(await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), first, owned)).toBe(7);
  });

  test("any other wait failure with no reap record is an abnormal exit (-1) with its diagnostic", async () => {
    const { logger, logs } = capturingLogger();
    const owned = createOwnedChildExits();
    expect(await settleSupervisorExit(Promise.reject(waitRejection("EINVAL")), owned.claim(45), owned, logger)).toBe(-1);
    expect(logs[0]?.data).toEqual({ pid: 45, cause: { kind: "wait-failed", diagnostic: "EINVAL: unknown error, waitpid" }, claim: "pending" });
  });

  test("any other wait failure when the reaper DID record a status: the real code stands and the wait error is logged beside it", async () => {
    const { logger, logs } = capturingLogger();
    const owned = createOwnedChildExits();
    const claim = owned.claim(46);
    owned.record(46, 7 << 8);
    expect(await settleSupervisorExit(Promise.reject(waitRejection("EINVAL")), claim, owned, logger)).toBe(7);
    expect(logs).toEqual([
      {
        level: "error",
        msg: "[thin-init] supervisor wait failed (not ECHILD); the PID-1 reaper's recorded status stands",
        data: {
          pid: 46,
          exitCode: 7,
          termination: { kind: "exited", code: 7 },
          waitError: "EINVAL: unknown error, waitpid",
        },
      },
    ]);
  });

  test("a logger that throws on the reconciliation log never rejects the settle: the recovered and the unaccounted exit codes stand, each reconciliation line on stderr", async () => {
    const owned = createOwnedChildExits();
    const claim = owned.claim(48);
    owned.record(48, 7 << 8);
    const { result: exitCodes, writes } = await withStderrCaptured(async () => [
      await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), claim, owned, throwingLogger),
      await settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), owned.claim(49), owned, throwingLogger),
    ]);
    expect(exitCodes).toEqual([7, -1]);
    expect(owned.claim(48).kind).toBe("claimed"); // released before the log, so a throwing log strands nothing
    expect(writes).toHaveLength(2);
    expect(writes[0]).toStartWith(
      "[host diagnostic fallback] info [thin-init] supervisor exit collected by the PID-1 reaper; status recovered from its reap record; pid=48 exitCode=7 ",
    );
    expect(writes[0]).toEndWith("; loggerError=logger info down");
    expect(writes[1]).toStartWith(
      "[host diagnostic fallback] error [thin-init] supervisor exit status unaccounted; counting it as an abnormal exit; pid=49 ",
    );
    expect(writes[1]).toEndWith("claim=pending; loggerError=logger error down");
  });

  test("composes with runThinInit: a reaper-won supervisor exit drives the restart budget instead of crashing PID 1", async () => {
    // The flake's production consequence: a rejected `exited` escaped runThinInit to
    // main().catch → process.exit(1), SIGKILLing every live worker. Every spawn here
    // loses the race; the loop must still reach a clean crash-loop give-up.
    const owned = createOwnedChildExits();
    let nextPid = 500;
    const result = await runThinInit(
      {
        spawnSupervisor: () => {
          const pid = nextPid++;
          const claim = owned.claim(pid);
          owned.record(pid, 7 << 8);
          return { exited: settleSupervisorExit(Promise.reject(waitRejection("ECHILD")), claim, owned) };
        },
        reapZombies: () => {},
        onSigchld: () => () => {},
      },
      { maxRestartsPerWindow: 2, windowMs: 60_000 },
      () => 1000,
      noopLogger,
    );
    expect(result.stoppedReason).toBe("crash-loop");
  });
});

const hasProcfs = existsSync("/proc/self/stat");

describe("the reaper/owner race, forced for real (own process; Linux /proc)", () => {
  test.skipIf(!hasProcfs)(
    "the REAL FFI reaper collecting the Bun-owned supervisor never rejects exited — the real exit code (7) and signal death (143) are recovered",
    async () => {
      const run = await runHarness(["bun", "run", join(__dirname, "init-owned-exit-harness.ts")]);
      const report = harnessReport(run);
      expect(run.exitCode, report).toBe(0); // a harness error (a pid that never became a zombie, say) exits 1
      expect(run.stdout, report).toContain("RESULT reaper-collected=2"); // the race path was really taken, both times
      expect(run.stdout, report).toContain("RESULT exit=7"); // pre-fix: "exit=rejected:ECHILD: unknown error, waitpid"
      expect(run.stdout, report).toContain("RESULT signal-exit=143");
      expect(run.stdout, report).toContain("RESULT unexpected=0"); // the adapter logged no warn or error recovering either exit
    },
    25_000,
  );
});

// ── End-to-end PID-1 reaping (gated on PID-namespace support) ────────────────────

const canUnshare = (() => {
  try {
    return Bun.spawnSync(["unshare", "-rpf", "--mount-proc", "true"]).success;
  } catch {
    return false;
  }
})();

describe("thin-init reaping end-to-end (real PID namespace)", () => {
  test.skipIf(!canUnshare)(
    "restarts the supervisor within budget and reaps every orphan worker (zero zombies, loop never hangs)",
    async () => {
      const run = await runHarness(["unshare", "-rpf", "--mount-proc", "bun", "run", join(__dirname, "init-reap-harness.ts")]);
      const report = harnessReport(run);
      expect(run.exitCode, report).toBe(0);
      expect(run.stdout, report).toContain("RESULT pid=1"); // ran as PID 1 in the namespace
      expect(run.stdout, report).toContain("RESULT stoppedReason=crash-loop"); // loop completed, never hung
      // Every cycle saw the supervisor's REAL exit code, even when the reaper won the
      // race for it (pre-fix, that interleaving rejected `exited` with ECHILD and
      // crashed the harness ~1 run in 60 under load).
      expect(run.stdout, report).toContain("RESULT exitCodes=[7,7,7]");
      // No warn or error beside the loop's restarts and give-up: an adapter error (an unaccounted exit, say) fails here.
      expect(run.stdout, report).toContain("RESULT unexpected=0");
      expect(run.stdout, report).toContain("RESULT zombies=0"); // FFI waitpid reaped all orphans
    },
    25_000,
  );

  test.skipIf(!canUnshare)(
    "beginTermination broadcasts SIGTERM to all pod workers so they drain gracefully (pid===1)",
    async () => {
      const run = await runHarness(["unshare", "-rpf", "--mount-proc", "bun", "run", join(__dirname, "init-broadcast-harness.ts")]);
      const report = harnessReport(run);
      expect(run.exitCode, report).toBe(0);
      expect(run.stdout, report).toContain("RESULT pid=1"); // ran as PID 1
      expect(run.stdout, report).toContain("RESULT codes=[0,0,0]"); // all 3 workers caught SIGTERM and drained (exit 0)
    },
    25_000,
  );
});
