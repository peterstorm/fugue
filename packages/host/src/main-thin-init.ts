/**
 * @fuguejs/host — the thin-init binary: PID 1 of the multi-tenant pod (AD-2).
 * See `supervisor/lifecycle/thin-init.ts` for the topology and restart policy.
 *
 * It deliberately does not `parseHostConfig`: a bad value must not crash-loop
 * PID 1, so it reads only its own three knobs and the drain budget they must
 * cover, with safe defaults, and leaves all other config to the supervisor.
 *
 * @satisfies AD-2  — production PID-1 that survives supervisor restarts.
 * @satisfies FR-019/FR-020/FR-021, SC-006 — live workers persist + are re-adopted.
 */

import path from "node:path";
import { runThinInit } from "./supervisor/lifecycle/thin-init.js";
import type { ThinInitConfig, InitProcessPort, ReapOutcome } from "./supervisor/lifecycle/thin-init.js";
import { createBunInitProcessAdapter } from "./supervisor/lifecycle/bun-init-process-adapter.js";
import { DEFAULT_DRAIN_TIMEOUT_MS, MIN_DRAIN_TIMEOUT_MS, workerStopBudgetMs } from "./domain/drain-budget.js";
import { logWithoutThrowing } from "./diagnostic-logging.js";
import type { LogPort } from "./ports.js";
import { createJsonConsoleLogger } from "./entrypoint-wiring.js";

type ThinInitEnvName =
  | "THIN_INIT_MAX_SUPERVISOR_RESTARTS"
  | "THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS"
  | "THIN_INIT_SHUTDOWN_GRACE_MS"
  | "DRAIN_TIMEOUT_MS";

export interface ThinInitEnvWarning {
  readonly name: ThinInitEnvName;
  readonly raw: string;
  readonly fallback: number;
  readonly minimum: number;
}

interface ThinInitEnvConfig extends ThinInitConfig {
  readonly shutdownGraceMs: number;
  readonly drainTimeoutMs: number;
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
 * typo. The grace defaults to what a worker may take to stop, so raising
 * `DRAIN_TIMEOUT_MS` raises it too. A grace of 0 is valid: exit at once,
 * SIGKILLing draining workers.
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
  const drainTimeout = parseIntEnv(
    "DRAIN_TIMEOUT_MS",
    env.DRAIN_TIMEOUT_MS,
    DEFAULT_DRAIN_TIMEOUT_MS,
    MIN_DRAIN_TIMEOUT_MS,
  );
  const shutdownGrace = parseIntEnv(
    "THIN_INIT_SHUTDOWN_GRACE_MS",
    env.THIN_INIT_SHUTDOWN_GRACE_MS,
    workerStopBudgetMs(drainTimeout.value),
    0,
  );
  const warnings = [restarts.warning, window.warning, drainTimeout.warning, shutdownGrace.warning]
    .filter((warning): warning is ThinInitEnvWarning => warning !== null);

  return {
    maxRestartsPerWindow: restarts.value,
    windowMs: window.value,
    shutdownGraceMs: shutdownGrace.value,
    drainTimeoutMs: drainTimeout.value,
    warnings: Object.freeze(warnings),
  };
};

interface ShutdownDeps {
  readonly beginTermination: (sig: "SIGTERM" | "SIGINT") => void;
  readonly isTerminating: () => boolean;
  readonly reapZombies: () => ReapOutcome;
  readonly graceMs: number;
  readonly logger: LogPort;
  readonly exit: (code: number) => void;
  /** Production passes timers that are not unref'd. */
  readonly setGraceTimer: (fn: () => void, ms: number) => void;
  readonly setDrainPoll: (fn: () => void, ms: number) => void;
}

/** Polled, not SIGCHLD-driven: signals coalesce, and Bun may collect the last child itself. */
const DRAIN_POLL_MS = 100;

/**
 * The first signal forwards shutdown; PID 1 then exits as soon as no child is
 * left, or when the grace window ends. A repeat must not re-arm the timers.
 */
export const createShutdownHandler = (deps: ShutdownDeps): ((sig: "SIGTERM" | "SIGINT") => void) => (sig) => {
  if (deps.isTerminating()) return;
  const { graceMs, logger } = deps;
  logWithoutThrowing(logger, "warn", "[thin-init] shutdown signal received — draining supervisor + workers, exiting pod", { sig, graceMs });
  deps.beginTermination(sig);
  deps.setGraceTimer(() => {
    logWithoutThrowing(logger, "warn", "[thin-init] shutdown grace ended before every process exited — exiting pod, the rest are killed", { graceMs });
    deps.exit(0);
  }, graceMs);
  deps.setDrainPoll(() => {
    if (deps.reapZombies() !== "none-left") return;
    logWithoutThrowing(logger, "info", "[thin-init] supervisor + workers have exited — exiting pod", { sig });
    deps.exit(0);
  }, DRAIN_POLL_MS);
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
 * The reaper must outlive the supervise loop, which reaps only when a supervisor
 * exits. The uninstaller is deliberately discarded.
 */
export const installProcessLifetimeReaper = (
  proc: Pick<InitProcessPort, "onSigchld" | "reapZombies">,
): void => {
  proc.onSigchld(() => {
    proc.reapZombies();
  });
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
  if (cfg.shutdownGraceMs < cfg.drainTimeoutMs) {
    logger.warn("[thin-init] THIN_INIT_SHUTDOWN_GRACE_MS is shorter than DRAIN_TIMEOUT_MS — a shutdown can kill workers mid-drain", {
      shutdownGraceMs: cfg.shutdownGraceMs,
      drainTimeoutMs: cfg.drainTimeoutMs,
    });
  }
  return cfg;
};

const installShutdownSignals = (
  adapter: ReturnType<typeof createBunInitProcessAdapter>,
  cfg: ThinInitEnvConfig,
  logger: LogPort,
): void => {
  // PID 1 has no default signal dispositions: without a handler SIGTERM is ignored.
  const onSignal = createShutdownHandler({
    ...adapter,
    graceMs: cfg.shutdownGraceMs,
    logger,
    exit: (code) => process.exit(code),
    // Never unref: once the loop stops these timers alone keep PID 1 alive, and
    // its exit SIGKILLs the workers still draining.
    setGraceTimer: (fn, ms) => {
      setTimeout(fn, ms);
    },
    setDrainPoll: (fn, ms) => {
      setInterval(fn, ms);
    },
  });
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
};

const main = async (): Promise<void> => {
  const logger = createJsonConsoleLogger();
  installLastResortErrorNets(logger);
  const cfg = readThinInitConfig(logger);
  // A sibling of this file (src/ in dev, dist/ in build).
  const supervisorEntry = path.join(path.dirname(process.argv[1] ?? ""), "main-supervisor.ts");

  const adapter = createBunInitProcessAdapter({ supervisorEntry }, logger);

  installProcessLifetimeReaper(adapter);

  installShutdownSignals(adapter, cfg, logger);

  logger.info("[thin-init] starting (PID 1)", {
    pid: process.pid,
    supervisorEntry,
    maxRestartsPerWindow: cfg.maxRestartsPerWindow,
    windowMs: cfg.windowMs,
  });

  const { stoppedReason } = await runThinInit(
    adapter,
    { maxRestartsPerWindow: cfg.maxRestartsPerWindow, windowMs: cfg.windowMs },
    () => Date.now(),
    logger,
  );

  // On "shutdown" the drain poll and the grace timer own the exit.
  if (stoppedReason === "crash-loop") {
    logger.error("[thin-init] exiting after supervisor crash-loop budget exhausted", { stoppedReason });
    process.exit(1);
  }
};

// Run only as the entrypoint, never when a test imports this module.
const invokedScript = process.argv[1] ?? "";
if (invokedScript.endsWith("main-thin-init.ts") || invokedScript.endsWith("main-thin-init.js")) {
  main().catch((e) => {
    console.error("Fatal error during thin-init startup:", e);
    process.exit(1);
  });
}
