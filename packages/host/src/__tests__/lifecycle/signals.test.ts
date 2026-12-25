/**
 * Tests for signal handler registration and lifecycle.
 *
 * Tests SIGTERM/SIGINT → onShutdown, double-signal → force exit,
 * and uncaught exceptions → exit(1).
 *
 * Strategy: every handler runs against a fake `ProcessSignalPort` that records
 * its listeners and exits. Nothing here touches the real process, so this file
 * shares the test runner with every other suite: a handler that exits after
 * its test has finished records that exit in the fake instead of ending the run.
 */

import { describe, it, expect, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "@fuguejs/framework";
import { realProcessSignalPort } from "../../entrypoint-wiring.js";
import { bootOwningProcess, registerSignalHandlers } from "../../lifecycle/signals.js";
import type {
  ProcessExitCode,
  ProcessSignalEvent,
  ProcessSignalListener,
  ProcessSignalPort,
} from "../../lifecycle/signals.js";
import type { LogPort } from "../../ports.js";

// ── Fakes ──────────────────────────────────────────────────────────────────

type LogLine = { readonly level: string; readonly msg: string; readonly data?: Record<string, unknown> | undefined };

const createTestLogger = (): { readonly logger: LogPort; readonly logs: LogLine[] } => {
  const logs: LogLine[] = [];
  const logger: LogPort = {
    info: (msg, data) => { logs.push({ level: "info", msg, data }); },
    warn: (msg, data) => { logs.push({ level: "warn", msg, data }); },
    error: (msg, data) => { logs.push({ level: "error", msg, data }); },
  };
  return { logger, logs };
};

type FakeProcess = {
  readonly port: ProcessSignalPort;
  readonly exits: readonly ProcessExitCode[];
  readonly emit: (event: ProcessSignalEvent, payload?: unknown) => void;
  readonly listenerCount: (event: ProcessSignalEvent) => number;
};

const fakeProcess = (): FakeProcess => {
  const listeners = new Map<ProcessSignalEvent, ProcessSignalListener[]>();
  const exits: ProcessExitCode[] = [];
  const of = (event: ProcessSignalEvent): ProcessSignalListener[] => listeners.get(event) ?? [];
  return {
    port: {
      on: (event, listener) => { listeners.set(event, [...of(event), listener]); },
      off: (event, listener) => { listeners.set(event, of(event).filter((l) => l !== listener)); },
      exit: (code) => { exits.push(code); },
    },
    exits,
    emit: (event, payload) => { for (const listener of of(event)) listener(payload); },
    listenerCount: (event) => of(event).length,
  };
};

/** One macrotask turn: every microtask an emitted handler queued has run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const EVENTS: readonly ProcessSignalEvent[] = ["SIGTERM", "SIGINT", "uncaughtException", "unhandledRejection"];

// ── Tests ──────────────────────────────────────────────────────────────────

describe("registerSignalHandlers", () => {
  it("registers one listener per lifecycle event on the injected port, and unregister removes them all", () => {
    const proc = fakeProcess();
    const handle = registerSignalHandlers({ onShutdown: async () => {}, logger: createTestLogger().logger, process: proc.port });

    for (const event of EVENTS) expect(proc.listenerCount(event)).toBe(1);
    handle.unregister();
    for (const event of EVENTS) expect(proc.listenerCount(event)).toBe(0);
  });

  it("never touches the real process: no process-wide listener, no real exit", async () => {
    const before = EVENTS.map((event) => process.listenerCount(event));
    const proc = fakeProcess();
    const handle = registerSignalHandlers({ onShutdown: async () => {}, logger: createTestLogger().logger, process: proc.port });

    proc.emit("SIGTERM");
    await settle();

    expect(EVENTS.map((event) => process.listenerCount(event))).toEqual(before);
    expect(proc.exits).toEqual([0]);
    handle.unregister();
  });

  it("SIGTERM calls onShutdown, logs the signal and exits 0", async () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    let shutdowns = 0;
    registerSignalHandlers({ onShutdown: async () => { shutdowns += 1; }, logger, process: proc.port });

    proc.emit("SIGTERM");
    await settle();

    expect(shutdowns).toBe(1);
    expect(logs.some((l) => l.msg.includes("SIGTERM"))).toBe(true);
    expect(proc.exits).toEqual([0]);
  });

  it("SIGINT calls onShutdown and exits 0", async () => {
    const proc = fakeProcess();
    let shutdowns = 0;
    registerSignalHandlers({ onShutdown: async () => { shutdowns += 1; }, logger: createTestLogger().logger, process: proc.port });

    proc.emit("SIGINT");
    await settle();

    expect(shutdowns).toBe(1);
    expect(proc.exits).toEqual([0]);
  });

  it("does not exit before onShutdown has finished", async () => {
    const proc = fakeProcess();
    const drained = Promise.withResolvers<void>();
    registerSignalHandlers({ onShutdown: () => drained.promise, logger: createTestLogger().logger, process: proc.port });

    proc.emit("SIGTERM");
    await settle();
    expect(proc.exits).toEqual([]);

    drained.resolve();
    await settle();
    expect(proc.exits).toEqual([0]);
  });

  it("INVARIANT: double-SIGTERM forces immediate exit with code 1 and never starts a second shutdown", async () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    const drained = Promise.withResolvers<void>();
    let shutdowns = 0;
    registerSignalHandlers({
      onShutdown: () => { shutdowns += 1; return drained.promise; },
      logger,
      process: proc.port,
    });

    proc.emit("SIGTERM");
    await settle();
    proc.emit("SIGTERM");

    expect(proc.exits).toEqual([1]);
    expect(logs.some((l) => l.level === "warn" && l.msg.includes("forcing immediate exit"))).toBe(true);
    expect(shutdowns).toBe(1);

    // The real process ended at the forced exit, so the first shutdown finishing
    // later must not exit again: the port sees exactly the one forced exit.
    drained.resolve();
    await settle();
    expect(proc.exits).toEqual([1]);
    expect(shutdowns).toBe(1);
  });

  it("INVARIANT: an uncaught exception during a drain exits 1, and the drain finishing later never exits 0 after it", async () => {
    const proc = fakeProcess();
    const drained = Promise.withResolvers<void>();
    registerSignalHandlers({ onShutdown: () => drained.promise, logger: createTestLogger().logger, process: proc.port });

    proc.emit("SIGTERM");
    await settle();
    proc.emit("uncaughtException", new Error("boom mid-drain"));
    drained.resolve();
    await settle();

    expect(proc.exits).toEqual([1]);
  });

  it("onShutdown throwing exits with code 1 and logs the error", async () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    registerSignalHandlers({
      onShutdown: async () => { throw new Error("shutdown failed"); },
      logger,
      process: proc.port,
    });

    proc.emit("SIGTERM");
    await settle();

    expect(proc.exits).toEqual([1]);
    expect(logs.some((l) => l.level === "error" && l.msg.includes("shutdown") && l.data?.error === "shutdown failed")).toBe(true);
  });

  it("a logger that throws during shutdown still exits with code 1", async () => {
    const proc = fakeProcess();
    const throwing: LogPort = {
      info: () => { throw new Error("log sink down"); },
      warn: () => { throw new Error("log sink down"); },
      error: () => { throw new Error("log sink down"); },
    };
    registerSignalHandlers({ onShutdown: async () => {}, logger: throwing, process: proc.port });

    proc.emit("SIGTERM");
    await settle();

    expect(proc.exits).toEqual([1]);
  });

  it.each(["uncaughtException", "unhandledRejection"] as const)(
    "INVARIANT: a logger that throws while reporting a %s still requests exit 1",
    (event) => {
      const proc = fakeProcess();
      const throwing: LogPort = {
        info: () => { throw new Error("log sink down"); },
        warn: () => { throw new Error("log sink down"); },
        error: () => { throw new Error("log sink down"); },
      };
      registerSignalHandlers({ onShutdown: async () => {}, logger: throwing, process: proc.port });

      // The real port ends the process inside exit(1), so the logger's throw never
      // surfaces there; the fake returns, so the throw propagates after the exit.
      expect(() => proc.emit(event, new Error("boom"))).toThrow("log sink down");
      expect(proc.exits).toEqual([1]);
    },
  );

  it("INVARIANT: uncaught exception exits with code 1", () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    registerSignalHandlers({ onShutdown: async () => {}, logger, process: proc.port });

    proc.emit("uncaughtException", new Error("boom"));

    expect(proc.exits).toEqual([1]);
    expect(logs.some((l) => l.level === "error" && l.msg.includes("Uncaught exception") && l.data?.error === "boom")).toBe(true);
  });

  it("INVARIANT: unhandled rejection exits with code 1, whatever the reason; a later one is logged but never exits again", () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    registerSignalHandlers({ onShutdown: async () => {}, logger, process: proc.port });

    proc.emit("unhandledRejection", new Error("rejected"));
    proc.emit("unhandledRejection", "a bare string");

    expect(proc.exits).toEqual([1]);
    const rejections = logs.filter((l) => l.level === "error" && l.msg.includes("Unhandled promise rejection"));
    expect(rejections.map((l) => l.data?.error)).toEqual(["rejected", "a bare string"]);
  });

  it("an unregistered handler set ignores later events", async () => {
    const proc = fakeProcess();
    let shutdowns = 0;
    const handle = registerSignalHandlers({ onShutdown: async () => { shutdowns += 1; }, logger: createTestLogger().logger, process: proc.port });
    handle.unregister();

    for (const event of EVENTS) proc.emit(event, new Error("late"));
    await settle();

    expect(shutdowns).toBe(0);
    expect(proc.exits).toEqual([]);
  });

  it("can register and unregister multiple times without leaks", () => {
    const proc = fakeProcess();
    for (let i = 0; i < 5; i++) {
      registerSignalHandlers({ onShutdown: async () => {}, logger: createTestLogger().logger, process: proc.port }).unregister();
    }
    for (const event of EVENTS) expect(proc.listenerCount(event)).toBe(0);
  });
});

describe("bootOwningProcess (the entrypoints' boot step)", () => {
  it("after a successful boot, registers SIGTERM, SIGINT, uncaughtException and unhandledRejection on the injected port, and SIGTERM drains the booted host", async () => {
    const proc = fakeProcess();
    let drains = 0;

    const owned = await bootOwningProcess(async () => ok({ shutdown: async () => { drains += 1; } }), {
      logger: createTestLogger().logger,
      process: proc.port,
    });

    expect(owned.ok).toBe(true);
    for (const event of EVENTS) expect(proc.listenerCount(event)).toBe(1);
    proc.emit("SIGTERM");
    await settle();
    expect(drains).toBe(1);
    expect(proc.exits).toEqual([0]);
  });

  it("a refused boot registers no listener and answers the boot's own error", async () => {
    const proc = fakeProcess();
    const refusal = { kind: "config-invalid", message: "boot refused" } as const;

    const owned = await bootOwningProcess(async () => err(refusal), { logger: createTestLogger().logger, process: proc.port });

    expect(owned).toEqual(err(refusal));
    for (const event of EVENTS) expect(proc.listenerCount(event)).toBe(0);
    expect(proc.exits).toEqual([]);
  });

  it("a boot that throws registers no listener", async () => {
    const proc = fakeProcess();

    const booting = bootOwningProcess(async () => { throw new Error("boot threw"); }, { logger: createTestLogger().logger, process: proc.port });

    await expect(booting).rejects.toThrow("boot threw");
    for (const event of EVENTS) expect(proc.listenerCount(event)).toBe(0);
  });

  // Each binary boots its host only through bootOwningProcess over the real
  // process port: a binary that called createHost directly, or handed the step
  // another port, would boot a host that ignores SIGTERM and skips the drain.
  const SRC = join(__dirname, "..", "..");
  it.each(["main.ts", "worker-main.ts"])("%s boots its host only through bootOwningProcess over realProcessSignalPort", (entrypoint) => {
    const source = readFileSync(join(SRC, entrypoint), "utf8");
    const step = source.indexOf("bootOwningProcess(");
    expect(step).toBeGreaterThan(-1);
    expect(source.match(/\bcreateHost\(/g)).toHaveLength(1);
    expect(source.indexOf("createHost(")).toBeGreaterThan(step);
    expect(source.slice(step)).toMatch(/\{ logger, process: realProcessSignalPort \}/);
    expect(source).not.toMatch(/\bregisterSignalHandlers\(/);
  });
});

// ── The real port (entrypoint-wiring.ts) ─────────────────────────────────────
// Every other row runs a fake port, so this is the one place the binaries'
// port is shown to reach the process: each member delegates to the matching
// process method with the same arguments, and to no other. The process
// methods are spied with no-op implementations, so nothing is installed on the
// shared runner's process and nothing exits it.

describe("realProcessSignalPort", () => {
  /** What the spied process.exit throws in place of exiting: it returns `never`, as the real one does. */
  const EXITED = new Error("process.exit reached");

  const spied = () => {
    const on = spyOn(process, "on").mockImplementation(() => process);
    const off = spyOn(process, "off").mockImplementation(() => process);
    const exit = spyOn(process, "exit").mockImplementation(() => {
      throw EXITED;
    });
    return { on, off, exit, restore: () => [on, off, exit].forEach((spy) => spy.mockRestore()) };
  };

  const LISTENER: ProcessSignalListener = () => {};

  it.each([...EVENTS])("on(%s) registers the listener on the process, and only there", (event) => {
    const { on, off, exit, restore } = spied();
    try {
      realProcessSignalPort.on(event, LISTENER);
      expect<unknown>(on.mock.calls).toEqual([[event, LISTENER]]);
      expect(off).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it.each([...EVENTS])("off(%s) removes the listener from the process, and only there", (event) => {
    const { on, off, exit, restore } = spied();
    try {
      realProcessSignalPort.off(event, LISTENER);
      expect<unknown>(off.mock.calls).toEqual([[event, LISTENER]]);
      expect(on).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it.each([0, 1] as const)("exit(%d) exits the process with that code", (code) => {
    const { on, off, exit, restore } = spied();
    try {
      expect(() => realProcessSignalPort.exit(code)).toThrow(EXITED);
      expect(exit.mock.calls).toEqual([[code]]);
      expect(on).not.toHaveBeenCalled();
      expect(off).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});
