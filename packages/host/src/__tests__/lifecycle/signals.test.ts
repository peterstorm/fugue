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

import { describe, it, expect } from "bun:test";
import { registerSignalHandlers } from "../../lifecycle/signals.js";
import type {
  ProcessExitCode,
  ProcessSignalEvent,
  ProcessSignalListener,
  ProcessSignalPort,
} from "../../lifecycle/signals.js";
import type { LogPort } from "../../ports.js";

// ── Fakes ──────────────────────────────────────────────────────────────────

type LogLine = { readonly level: string; readonly msg: string; readonly data?: Record<string, unknown> };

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

const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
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
    const drained = deferred();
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
    const drained = deferred();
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

    // The first shutdown finishing later exits through the same port; with the
    // real process the forced exit has already ended it.
    drained.resolve();
    await settle();
    expect(proc.exits).toEqual([1, 0]);
    expect(shutdowns).toBe(1);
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

  it("INVARIANT: uncaught exception exits with code 1", () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    registerSignalHandlers({ onShutdown: async () => {}, logger, process: proc.port });

    proc.emit("uncaughtException", new Error("boom"));

    expect(proc.exits).toEqual([1]);
    expect(logs.some((l) => l.level === "error" && l.msg.includes("Uncaught exception") && l.data?.error === "boom")).toBe(true);
  });

  it("INVARIANT: unhandled rejection exits with code 1, whatever the reason", () => {
    const proc = fakeProcess();
    const { logger, logs } = createTestLogger();
    registerSignalHandlers({ onShutdown: async () => {}, logger, process: proc.port });

    proc.emit("unhandledRejection", new Error("rejected"));
    proc.emit("unhandledRejection", "a bare string");

    expect(proc.exits).toEqual([1, 1]);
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
