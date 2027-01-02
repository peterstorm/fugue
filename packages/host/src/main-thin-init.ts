#!/usr/bin/env -S bun --no-env-file
/**
 * @fuguejs/host — the thin-init binary: PID 1 of the multi-tenant pod (AD-2).
 * See `supervisor/lifecycle/thin-init.ts` for the topology and restart policy.
 *
 * It deliberately does not `parseHostConfig`: a bad value must not crash-loop
 * PID 1, so it reads only its own three knobs, plus the `DRAIN_TIMEOUT_MS` that the
 * shutdown grace must cover, with safe defaults. All other config is the supervisor's.
 *
 * @satisfies AD-2  — production PID-1 that survives supervisor restarts.
 * @satisfies FR-019/FR-020/FR-021, SC-006 — live workers persist + are re-adopted.
 */

import { match } from "ts-pattern";
import { runThinInit } from "./supervisor/lifecycle/thin-init.js";
import type { ThinInitConfig, InitProcessPort, ReapOutcome } from "./supervisor/lifecycle/thin-init.js";
import { createBunInitProcessAdapter } from "./supervisor/lifecycle/bun-init-process-adapter.js";
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  MAX_DRAIN_TIMEOUT_MS,
  MAX_TIMER_MS,
  MIN_DRAIN_TIMEOUT_MS,
  workerStopBudgetMs,
} from "./domain/drain-budget.js";
import { logWithoutThrowing } from "./diagnostic-logging.js";
import type { LogPort } from "./ports.js";
import { createJsonConsoleLogger, envFileGuardFailure, resolveSiblingEntrypoint } from "./entrypoint-wiring.js";

type ThinInitEnvName =
  | "THIN_INIT_MAX_SUPERVISOR_RESTARTS"
  | "THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS"
  | "THIN_INIT_SHUTDOWN_GRACE_MS"
  | "DRAIN_TIMEOUT_MS";

interface IntRange {
  readonly fallback: number;
  readonly minimum: number;
  readonly maximum: number;
}

interface InvalidValueWarning extends IntRange {
  readonly kind: "invalid-value";
  readonly name: ThinInitEnvName;
  readonly raw: string;
}

/** The grace is explicit and shorter than a worker may take to stop. */
interface ShortGraceWarning {
  readonly kind: "grace-shorter-than-worker-stop";
  readonly shutdownGraceMs: number;
  readonly workerStopMs: number;
}

export type ThinInitEnvWarning = InvalidValueWarning | ShortGraceWarning;

interface ThinInitEnvConfig extends ThinInitConfig {
  readonly shutdownGraceMs: number;
  readonly warnings: readonly ThinInitEnvWarning[];
}

type ThinInitEnv = Readonly<Record<string, string | undefined>>;

const parseIntEnv = (
  env: ThinInitEnv,
  name: ThinInitEnvName,
  range: IntRange,
): { readonly value: number; readonly warnings: readonly InvalidValueWarning[] } => {
  const raw = env[name];
  // Empty means the default: `Number("")` is 0, which would pass `min 0` and turn
  // an empty grace var into a 0ms drain window.
  if (raw === undefined || raw.trim() === "") return { value: range.fallback, warnings: [] };
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= range.minimum && parsed <= range.maximum
    ? { value: parsed, warnings: [] }
    : { value: range.fallback, warnings: [{ kind: "invalid-value", name, raw, ...range }] };
};

/**
 * An invalid value falls back to its default: PID 1 never refuses to start over a
 * typo. The grace defaults to what a worker may take to stop, so raising
 * `DRAIN_TIMEOUT_MS` raises it too. A grace of 0 is valid, with a warning: exit at
 * once, SIGKILLing draining workers.
 */
export const parseThinInitEnv = (env: ThinInitEnv): ThinInitEnvConfig => {
  const restarts = parseIntEnv(env, "THIN_INIT_MAX_SUPERVISOR_RESTARTS", { fallback: 5, minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
  const window = parseIntEnv(env, "THIN_INIT_SUPERVISOR_RESTART_WINDOW_MS", { fallback: 60_000, minimum: 1000, maximum: Number.MAX_SAFE_INTEGER });
  const drainTimeout = parseIntEnv(env, "DRAIN_TIMEOUT_MS", {
    fallback: DEFAULT_DRAIN_TIMEOUT_MS,
    minimum: MIN_DRAIN_TIMEOUT_MS,
    maximum: MAX_DRAIN_TIMEOUT_MS,
  });
  const workerStopMs = workerStopBudgetMs(drainTimeout.value);
  const shutdownGrace = parseIntEnv(env, "THIN_INIT_SHUTDOWN_GRACE_MS", { fallback: workerStopMs, minimum: 0, maximum: MAX_TIMER_MS });
  const shortGrace: readonly ShortGraceWarning[] = shutdownGrace.value < workerStopMs
    ? [{ kind: "grace-shorter-than-worker-stop", shutdownGraceMs: shutdownGrace.value, workerStopMs }]
    : [];

  return {
    maxRestartsPerWindow: restarts.value,
    windowMs: window.value,
    shutdownGraceMs: shutdownGrace.value,
    warnings: Object.freeze([...restarts.warnings, ...window.warnings, ...drainTimeout.warnings, ...shutdownGrace.warnings, ...shortGrace]),
  };
};

interface ShutdownDeps {
  readonly beginTermination: (sig: "SIGTERM" | "SIGINT") => void;
  readonly isTerminating: () => boolean;
  readonly reapZombies: () => ReapOutcome;
  /**
   * The supervise loop has ended, so it has reported how the supervisor exited. The
   * kernel can say that no child is left before Bun settles the supervisor's exit.
   */
  readonly supervisionEnded: () => boolean;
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
 * The first signal forwards shutdown; PID 1 then exits as soon as no child is left
 * and the supervisor's exit is reported, or when the grace window ends. A repeat
 * must not re-arm the timers.
 */
export const createShutdownHandler = (deps: ShutdownDeps): ((sig: "SIGTERM" | "SIGINT") => void) => (sig) => {
  if (deps.isTerminating()) return;
  const { graceMs, logger } = deps;
  logWithoutThrowing(logger, "warn", "[thin-init] shutdown signal received — draining supervisor + workers, exiting pod", { sig, graceMs });
  deps.beginTermination(sig);
  deps.setGraceTimer(() => {
    logWithoutThrowing(logger, "warn", "[thin-init] shutdown grace ended — exiting pod, any process still running is killed", { graceMs, children: deps.reapZombies(), supervisionEnded: deps.supervisionEnded() });
    deps.exit(0);
  }, graceMs);
  deps.setDrainPoll(() => {
    if (deps.reapZombies() !== "none-left" || !deps.supervisionEnded()) return;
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
    const message = match(warning)
      .with({ kind: "invalid-value" }, () => "[thin-init] invalid environment value — using safe default")
      .with({ kind: "grace-shorter-than-worker-stop" }, () =>
        "[thin-init] THIN_INIT_SHUTDOWN_GRACE_MS is shorter than DRAIN_TIMEOUT_MS plus worker teardown — a shutdown can kill workers before they are done")
      .exhaustive();
    logger.warn(message, { ...warning });
  }
  return cfg;
};

const installShutdownSignals = (
  adapter: ReturnType<typeof createBunInitProcessAdapter>,
  cfg: ThinInitEnvConfig,
  supervisionEnded: () => boolean,
  logger: LogPort,
): void => {
  // PID 1 has no default signal dispositions: without a handler SIGTERM is ignored.
  const onSignal = createShutdownHandler({
    ...adapter,
    supervisionEnded,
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
  const envGuard = envFileGuardFailure();
  if (envGuard !== undefined) {
    logger.error(`[thin-init] ${envGuard}`);
    process.exit(1);
  }
  const cfg = readThinInitConfig(logger);
  // A `.ts` sibling in src/ or a `.js` sibling in a compiled build.
  const supervisorEntry = resolveSiblingEntrypoint(process.argv[1], "main-supervisor");

  const adapter = createBunInitProcessAdapter({ supervisorEntry }, logger);

  installProcessLifetimeReaper(adapter);

  let supervisionEnded = false;
  installShutdownSignals(adapter, cfg, () => supervisionEnded, logger);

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

  match(stoppedReason)
    .with("crash-loop", () => {
      logger.error("[thin-init] exiting after supervisor crash-loop budget exhausted", { stoppedReason });
      process.exit(1);
    })
    .with("shutdown", () => {
      // The drain poll and the grace timer own the exit.
      supervisionEnded = true;
    })
    .exhaustive();
};

// Run only as the entrypoint, never when a test imports this module.
const invokedScript = process.argv[1] ?? "";
if (invokedScript.endsWith("main-thin-init.ts") || invokedScript.endsWith("main-thin-init.js")) {
  main().catch((e) => {
    console.error("Fatal error during thin-init startup:", e);
    process.exit(1);
  });
}
