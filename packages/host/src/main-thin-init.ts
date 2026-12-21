/**
 * @fuguejs/host — the thin-init binary: PID 1 of the multi-tenant pod (AD-2).
 * See `supervisor/lifecycle/thin-init.ts` for the topology and restart policy.
 *
 * It deliberately does not `parseHostConfig`: a bad value must not crash-loop
 * PID 1, so it reads only its own three knobs with safe defaults and leaves all
 * other config to the supervisor.
 *
 * @satisfies AD-2  — production PID-1 that survives supervisor restarts.
 * @satisfies FR-019/FR-020/FR-021, SC-006 — live workers persist + are re-adopted.
 */

import path from "node:path";
import { runThinInit } from "./supervisor/lifecycle/thin-init.js";
import type { ThinInitConfig, InitProcessPort } from "./supervisor/lifecycle/thin-init.js";
import { createBunInitProcessAdapter } from "./supervisor/lifecycle/bun-init-process-adapter.js";
import type { LogPort } from "./ports.js";
import { createJsonConsoleLogger } from "./entrypoint-wiring.js";

type ThinInitEnvName =
  | "THIN_INIT_MAX_SUPERVISOR_RESTARTS"
  | "THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS"
  | "THIN_INIT_SHUTDOWN_GRACE_MS";

export interface ThinInitEnvWarning {
  readonly name: ThinInitEnvName;
  readonly raw: string;
  readonly fallback: number;
  readonly minimum: number;
}

interface ThinInitEnvConfig extends ThinInitConfig {
  readonly shutdownGraceMs: number;
  readonly warnings: readonly ThinInitEnvWarning[];
}

type ParsedIntEnv =
  | { readonly value: number; readonly warning: null }
  | { readonly value: number; readonly warning: ThinInitEnvWarning };

const parseIntEnv = (
  name: ThinInitEnvName,
  raw: string | undefined,
  fallback: number,
  minimum: number,
): ParsedIntEnv => {
  // Empty means the default: `Number("")` is 0, which would pass `min 0` and turn
  // an empty grace var into a 0ms drain window.
  if (raw === undefined || raw.trim() === "") return { value: fallback, warning: null };
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= minimum
    ? { value: parsed, warning: null }
    : { value: fallback, warning: { name, raw, fallback, minimum } };
};

/**
 * An invalid value falls back to its default: PID 1 never refuses to start over a
 * typo. A grace of 0 is valid: exit at once, SIGKILLing draining workers.
 */
export const parseThinInitEnv = (env: Readonly<Record<string, string | undefined>>): ThinInitEnvConfig => {
  const restarts = parseIntEnv(
    "THIN_INIT_MAX_SUPERVISOR_RESTARTS",
    env.THIN_INIT_MAX_SUPERVISOR_RESTARTS,
    5,
    1,
  );
  const window = parseIntEnv(
    "THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS",
    env.THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS,
    60_000,
    1000,
  );
  const shutdownGrace = parseIntEnv(
    "THIN_INIT_SHUTDOWN_GRACE_MS",
    env.THIN_INIT_SHUTDOWN_GRACE_MS,
    10_000,
    0,
  );
  const warnings = [restarts.warning, window.warning, shutdownGrace.warning]
    .filter((warning): warning is ThinInitEnvWarning => warning !== null);

  return {
    maxRestartsPerWindow: restarts.value,
    windowMs: window.value,
    shutdownGraceMs: shutdownGrace.value,
    warnings: Object.freeze(warnings),
  };
};

/**
 * The loop returns only on give-up, but a pod SIGTERM can cause that give-up.
 * During shutdown, exiting now would SIGKILL workers mid-drain, so defer to the
 * grace timer; otherwise exit non-zero for orchestrator backoff.
 */
export const decidePostLoopExit = (terminated: boolean): "defer-to-grace-timer" | "crash-loop-exit" =>
  terminated ? "defer-to-grace-timer" : "crash-loop-exit";

interface ShutdownDeps {
  readonly beginTermination: (sig: "SIGTERM" | "SIGINT") => void;
  readonly graceMs: number;
  readonly logger: LogPort;
  readonly exit: (code: number) => void;
  /** Production passes a setTimeout that is not unref'd. */
  readonly setGraceTimer: (fn: () => void, ms: number) => void;
}

interface ShutdownHandler {
  readonly onSignal: (sig: "SIGTERM" | "SIGINT") => void;
  readonly isTerminated: () => boolean;
}

/**
 * The first signal forwards shutdown and arms `exit(0)` after the grace window;
 * a repeat must not re-arm the timer.
 */
export const createShutdownHandler = (deps: ShutdownDeps): ShutdownHandler => {
  // Mirrors the adapter's `terminating` flag; both are set via `beginTermination`.
  let terminated = false;
  return {
    onSignal: (sig) => {
      if (terminated) return;
      terminated = true;
      deps.logger.warn("[thin-init] shutdown signal received — draining supervisor + workers, exiting pod", {
        sig,
        graceMs: deps.graceMs,
      });
      deps.beginTermination(sig);
      deps.setGraceTimer(() => deps.exit(0), deps.graceMs);
    },
    isTerminated: () => terminated,
  };
};

interface GlobalErrorHandlers {
  readonly onUncaughtException: (e: unknown) => void;
  readonly onUnhandledRejection: (reason: unknown) => void;
}

/**
 * A stray throw outside the startup chain would otherwise crash PID 1 and the
 * pod. These log at `error` and keep supervising; with no exit seam they cannot
 * exit.
 */
export const createGlobalErrorHandlers = (logger: LogPort): GlobalErrorHandlers => ({
  onUncaughtException: (e) =>
    logger.error("[thin-init] uncaught exception (PID 1 surviving — pod stays up)", {
      error: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack : undefined,
    }),
  onUnhandledRejection: (reason) =>
    logger.error("[thin-init] unhandled rejection (PID 1 surviving — pod stays up)", {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    }),
});

/**
 * The reaper must outlive the supervise loop: a parked loop never reaps, and
 * after a shutdown-driven give-up PID 1 lives on through the grace window while
 * workers drain. The uninstaller is deliberately discarded.
 */
export const installProcessLifetimeReaper = (
  proc: Pick<InitProcessPort, "onSigchld" | "reapZombies">,
): void => {
  proc.onSigchld(() => proc.reapZombies());
};

const installLastResortErrorNets = (logger: LogPort): void => {
  const errorHandlers = createGlobalErrorHandlers(logger);
  process.on("uncaughtException", errorHandlers.onUncaughtException);
  process.on("unhandledRejection", errorHandlers.onUnhandledRejection);
};

const readThinInitConfig = (logger: LogPort): ThinInitEnvConfig => {
  const cfg = parseThinInitEnv(process.env);
  for (const warning of cfg.warnings) {
    logger.warn("[thin-init] invalid environment value — using safe default", {
      ...warning,
    });
  }
  return cfg;
};

const installShutdownSignals = (
  adapter: ReturnType<typeof createBunInitProcessAdapter>,
  cfg: ThinInitEnvConfig,
  logger: LogPort,
): ShutdownHandler => {
  // PID 1 has no default signal dispositions: without a handler SIGTERM is ignored.
  const shutdown = createShutdownHandler({
    beginTermination: (sig) => adapter.beginTermination(sig),
    graceMs: cfg.shutdownGraceMs,
    logger,
    exit: (code) => process.exit(code),
    // Never unref: with the loop parked, an unref'd timer lets Bun exit at once
    // and SIGKILL the workers the grace window exists to drain.
    setGraceTimer: (fn, ms) => {
      setTimeout(fn, ms);
    },
  });
  process.on("SIGTERM", () => shutdown.onSignal("SIGTERM"));
  process.on("SIGINT", () => shutdown.onSignal("SIGINT"));
  return shutdown;
};

const exitAfterSuperviseLoop = (
  shutdown: ShutdownHandler,
  stoppedReason: string,
  logger: LogPort,
): void => {
  if (decidePostLoopExit(shutdown.isTerminated()) === "defer-to-grace-timer") {
    logger.info("[thin-init] supervise loop ended during shutdown — deferring to the grace timer for a clean drain+exit");
    return;
  }

  logger.error("[thin-init] exiting after supervisor crash-loop budget exhausted", { stoppedReason });
  process.exit(1);
};

const main = async (): Promise<void> => {
  const logger = createJsonConsoleLogger();
  installLastResortErrorNets(logger);
  const cfg = readThinInitConfig(logger);
  // A sibling of this file (src/ in dev, dist/ in build).
  const supervisorEntry = path.join(path.dirname(process.argv[1] ?? ""), "main-supervisor.ts");

  const adapter = createBunInitProcessAdapter({ supervisorEntry }, logger);

  installProcessLifetimeReaper(adapter);

  const shutdown = installShutdownSignals(adapter, cfg, logger);

  logger.info("[thin-init] starting (PID 1)", {
    pid: process.pid,
    supervisorEntry,
    maxRestartsPerWindow: cfg.maxRestartsPerWindow,
    windowMs: cfg.windowMs,
  });

  const result = await runThinInit(
    adapter,
    { maxRestartsPerWindow: cfg.maxRestartsPerWindow, windowMs: cfg.windowMs },
    () => Date.now(),
    logger,
  );

  exitAfterSuperviseLoop(shutdown, result.stoppedReason, logger);
};

// Run only as the entrypoint, never when a test imports this module.
const invokedScript = process.argv[1] ?? "";
if (invokedScript.endsWith("main-thin-init.ts") || invokedScript.endsWith("main-thin-init.js")) {
  main().catch((e) => {
    console.error("Fatal error during thin-init startup:", e);
    process.exit(1);
  });
}
