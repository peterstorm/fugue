/**
 * Graceful shutdown on SIGTERM/SIGINT, exit 1 on uncaught exceptions/rejections.
 * Process listeners and exit are reached only through the injected
 * `ProcessSignalPort`, so a test can never install a process-wide listener or
 * exit the runner. A second SIGTERM forces immediate exit.
 *
 * @satisfies FR-060 — exit cleanly on SIGTERM after draining in-flight requests
 * @satisfies NFR-020 — log startup/shutdown lifecycle events
 */

import { ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";

export type ProcessSignalEvent = "SIGTERM" | "SIGINT" | "uncaughtException" | "unhandledRejection";

type ShutdownSignal = Extract<ProcessSignalEvent, "SIGTERM" | "SIGINT">;

/** A listener for a process event; the payload is the error or rejection reason, absent for a signal. */
export type ProcessSignalListener = (payload?: unknown) => void;

export type ProcessExitCode = 0 | 1;

/**
 * `exit` is terminal for the real process but a fake returns, so handlers never
 * rely on it not returning: a registration requests exit at most once and every
 * later exit path is a no-op, keeping a fake's trace one a real process can produce.
 */
export type ProcessSignalPort = {
  readonly on: (event: ProcessSignalEvent, listener: ProcessSignalListener) => void;
  readonly off: (event: ProcessSignalEvent, listener: ProcessSignalListener) => void;
  readonly exit: (code: ProcessExitCode) => void;
};

export interface SignalHandlerDeps {
  readonly onShutdown: () => Promise<void>;
  readonly logger: LogPort;
  readonly process: ProcessSignalPort;
}

export interface SignalHandlerHandle {
  readonly unregister: () => void;
}

type ExitOnce = (code: ProcessExitCode) => void;

/** Later requests (drain finishing after a forced exit, a second rejection) are unreachable in a real process, so no-ops here. */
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

/** The exit sits in `finally` so a logger that throws while reporting the crash still exits 1. */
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

export type BootedHost = { readonly shutdown: () => Promise<void> };

/**
 * Boot the host and only then take ownership of the process (FR-060). A refused
 * or throwing boot registers nothing. Both entrypoints boot through this step,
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
