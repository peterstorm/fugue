/**
 * Signal handlers — graceful shutdown on SIGTERM/SIGINT, crash on uncaught exceptions.
 *
 * Process-wide listeners and process exit are reached ONLY through the injected
 * `ProcessSignalPort`. A binary entrypoint (`main.ts`, `worker-main.ts`) passes
 * the real process (`realProcessSignalPort` in `entrypoint-wiring.ts`); a test
 * passes a fake, so registering these handlers in a test never installs a
 * process-wide listener and can never exit the test runner.
 *
 * @satisfies FR-060 — Host MUST exit cleanly on SIGTERM after draining in-flight requests
 * @satisfies NFR-020 — Host MUST log startup/shutdown lifecycle events
 * INVARIANT: Double-SIGTERM forces immediate exit (prevents zombie processes during deployment)
 * INVARIANT: Uncaught exceptions and unhandled rejections exit with code 1 (fail-fast)
 */

import { ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";

// ── Types ──────────────────────────────────────────────────────────────────

/** The process events the host's lifecycle handlers listen to. */
export type ProcessSignalEvent = "SIGTERM" | "SIGINT" | "uncaughtException" | "unhandledRejection";

/** The signals that begin a graceful shutdown. */
type ShutdownSignal = Extract<ProcessSignalEvent, "SIGTERM" | "SIGINT">;

/** A listener for a process event; the payload is the error or rejection reason, absent for a signal. */
export type ProcessSignalListener = (payload?: unknown) => void;

/** How the process ends: 0 after a clean shutdown, 1 after a failure or a forced exit. */
export type ProcessExitCode = 0 | 1;

/**
 * The process-wide edge signal handling attaches to: listener registration and
 * exit. Only a binary entrypoint supplies the real process; everything else
 * (tests included) supplies a fake.
 *
 * `exit` is TERMINAL: the real process ends inside it (`process.exit` returns
 * `never`). A fake records the code and returns, so the handlers never rely on
 * `exit` not returning: a registration requests it at most once, and every
 * later path that would exit is a no-op. The trace a fake records is therefore
 * one a real process can produce.
 */
export type ProcessSignalPort = {
  readonly on: (event: ProcessSignalEvent, listener: ProcessSignalListener) => void;
  readonly off: (event: ProcessSignalEvent, listener: ProcessSignalListener) => void;
  readonly exit: (code: ProcessExitCode) => void;
};

/**
 * Callbacks for signal handling — wired by the binary entrypoint around the
 * booted host's `shutdown`.
 */
export interface SignalHandlerDeps {
  readonly onShutdown: () => Promise<void>;
  readonly logger: LogPort;
  readonly process: ProcessSignalPort;
}

/**
 * Handle returned from registerSignalHandlers — removes every listener it added.
 */
export interface SignalHandlerHandle {
  readonly unregister: () => void;
}

// ── Implementation ─────────────────────────────────────────────────────────

/** Request the process exit: the port's `exit` is terminal, so a registration requests it at most once. */
type ExitOnce = (code: ProcessExitCode) => void;

/**
 * The one exit request of a registration. The real process ends at the first
 * request; every later one (a drain finishing after a forced exit, a crash
 * during a drain, a second rejection) is unreachable there, so it is a no-op
 * here too, whatever the port does after the first.
 */
const exitOnceThrough = (proc: ProcessSignalPort): ExitOnce => {
  let requested = false;
  return (code) => {
    if (requested) return;
    requested = true;
    proc.exit(code);
  };
};

/** Each path ends at one exit request and returns there, so no path falls through into a second shutdown. */
const createShutdownHandler = (
  deps: Pick<SignalHandlerDeps, "onShutdown" | "logger">,
  exit: ExitOnce,
): ((signal: ShutdownSignal) => Promise<void>) => {
  const { onShutdown, logger } = deps;
  let shutdownInProgress = false;

  return async (signal) => {
    if (shutdownInProgress) {
      logger.warn(`Received ${signal} again — forcing immediate exit`);
      exit(1);
      return;
    }
    shutdownInProgress = true;
    logger.info(`Received ${signal} — beginning graceful shutdown`);

    try {
      await onShutdown();
    } catch (e) {
      logger.error("Error during shutdown", { error: safeErrorMessage(e) });
      exit(1);
      return;
    }
    logger.info("Graceful shutdown complete");
    exit(0);
  };
};

/**
 * A crash listener: log the error or rejection reason under `message`, then exit 1.
 * The exit sits in `finally`, so a logger that throws while reporting the crash
 * still requests exit 1 (the real port ends the process there, before the
 * logger's throw could surface as a second uncaught exception).
 */
const crashListener =
  (logger: LogPort, exit: ExitOnce, message: string): ProcessSignalListener =>
  (payload) => {
    try {
      logger.error(message, {
        error: safeErrorMessage(payload),
        stack: payload instanceof Error ? payload.stack : undefined,
      });
    } finally {
      exit(1);
    }
  };

/**
 * Register signal handlers for graceful shutdown on the injected process port.
 *
 * - SIGTERM → begin drain, stop accepting, wait for inflight, exit 0
 * - SIGINT → same (for dev mode Ctrl+C)
 * - Uncaught exception → log, exit 1
 * - Unhandled rejection → log, exit 1
 */
export const registerSignalHandlers = (deps: SignalHandlerDeps): SignalHandlerHandle => {
  const proc = deps.process;
  const exit = exitOnceThrough(proc);
  const handleShutdown = createShutdownHandler(deps, exit);

  // One fail-safe for both signals: a logger that throws inside the handler must still end the process.
  const onSignal =
    (signal: ShutdownSignal): ProcessSignalListener =>
    () => {
      handleShutdown(signal).catch(() => exit(1));
    };

  const listeners: ReadonlyArray<readonly [ProcessSignalEvent, ProcessSignalListener]> = [
    ["SIGTERM", onSignal("SIGTERM")],
    ["SIGINT", onSignal("SIGINT")],
    ["uncaughtException", crashListener(deps.logger, exit, "Uncaught exception — exiting")],
    ["unhandledRejection", crashListener(deps.logger, exit, "Unhandled promise rejection — exiting")],
  ];
  for (const [event, listener] of listeners) proc.on(event, listener);

  return {
    unregister: () => {
      for (const [event, listener] of listeners) proc.off(event, listener);
    },
  };
};

// ── Entrypoint wiring ──────────────────────────────────────────────────────

/** What a booted host hands its binary: the drain the signal handlers run. */
export type BootedHost = { readonly shutdown: () => Promise<void> };

/**
 * A binary's boot step (FR-060): boot the host, and only once it has booted
 * take ownership of the process through `proc` (SIGTERM/SIGINT drain the host
 * and then exit; an uncaught exception or unhandled rejection exits 1). A
 * refused boot registers nothing and answers its own error, so the binary's
 * failure path decides the exit; a boot that throws registers nothing either.
 * Both entrypoints (`main.ts`, `worker-main.ts`) boot through this one step,
 * so neither can boot a host without its signal handlers.
 */
export const bootOwningProcess = async <E>(
  boot: () => Promise<Result<BootedHost, E>>,
  deps: Pick<SignalHandlerDeps, "logger" | "process">,
): Promise<Result<SignalHandlerHandle, E>> => {
  const booted = await boot();
  if (!booted.ok) return booted;
  return ok(registerSignalHandlers({ onShutdown: booted.value.shutdown, logger: deps.logger, process: deps.process }));
};
