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

import { safeErrorMessage } from "@fuguejs/framework";
import type { LogPort } from "../ports.js";

// ── Types ──────────────────────────────────────────────────────────────────

/** The process events the host's lifecycle handlers listen to. */
export type ProcessSignalEvent = "SIGTERM" | "SIGINT" | "uncaughtException" | "unhandledRejection";

/** A listener for a process event; the payload is the error or rejection reason, absent for a signal. */
export type ProcessSignalListener = (payload?: unknown) => void;

/** How the process ends: 0 after a clean shutdown, 1 after a failure or a forced exit. */
export type ProcessExitCode = 0 | 1;

/**
 * The process-wide edge signal handling attaches to: listener registration and
 * exit. Only a binary entrypoint supplies the real process; everything else
 * (tests included) supplies a fake.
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

/**
 * Each path ends at exactly one `exit` and returns there: the injected exit may
 * return (a test fake does), so no path may fall through into a second shutdown.
 */
const createShutdownHandler = (deps: SignalHandlerDeps): ((signal: string) => Promise<void>) => {
  const { onShutdown, logger, process: proc } = deps;
  let shutdownInProgress = false;

  return async (signal: string) => {
    if (shutdownInProgress) {
      logger.warn(`Received ${signal} again — forcing immediate exit`);
      proc.exit(1);
      return;
    }
    shutdownInProgress = true;
    logger.info(`Received ${signal} — beginning graceful shutdown`);

    try {
      await onShutdown();
    } catch (e) {
      logger.error("Error during shutdown", { error: safeErrorMessage(e) });
      proc.exit(1);
      return;
    }
    logger.info("Graceful shutdown complete");
    proc.exit(0);
  };
};

const createCrashHandlers = (
  logger: LogPort,
  proc: ProcessSignalPort,
): { readonly uncaughtException: ProcessSignalListener; readonly unhandledRejection: ProcessSignalListener } => ({
  uncaughtException: (err) => {
    logger.error("Uncaught exception — exiting", {
      error: safeErrorMessage(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    proc.exit(1);
  },
  unhandledRejection: (reason) => {
    logger.error("Unhandled promise rejection — exiting", {
      error: safeErrorMessage(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
    proc.exit(1);
  },
});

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
  const handleShutdown = createShutdownHandler(deps);
  const { uncaughtException, unhandledRejection } = createCrashHandlers(deps.logger, proc);

  // A logger that throws inside the handler must still end the process.
  const sigterm: ProcessSignalListener = () => { handleShutdown("SIGTERM").catch(() => proc.exit(1)); };
  const sigint: ProcessSignalListener = () => { handleShutdown("SIGINT").catch(() => proc.exit(1)); };

  const listeners: ReadonlyArray<readonly [ProcessSignalEvent, ProcessSignalListener]> = [
    ["SIGTERM", sigterm],
    ["SIGINT", sigint],
    ["uncaughtException", uncaughtException],
    ["unhandledRejection", unhandledRejection],
  ];
  for (const [event, listener] of listeners) proc.on(event, listener);

  return {
    unregister: () => {
      for (const [event, listener] of listeners) proc.off(event, listener);
    },
  };
};
