/**
 * thin-init: the minimal PID 1 for the multi-tenant pod (AD-2). It parents the
 * supervisor and restarts it on any exit outside pod shutdown (within a crash-loop
 * budget), so a supervisor restart does not kill the workers: they are re-parented
 * to PID 1 and the new supervisor re-adopts them from the registry (multi-tenant spec
 * FR-019/FR-020, SC-006). As PID 1 it must also reap zombies.
 *
 * The production binary is `main-thin-init.ts` with `createBunInitProcessAdapter`.
 * The reaper races Bun for the supervisor's exit status; `supervisor-exit.ts`
 * reconciles it, so `spawnSupervisor().exited` never rejects.
 *
 * @satisfies AD-2  — thin init is PID 1; supervisor restart does NOT kill workers.
 * @satisfies multi-tenant spec FR-019 — live workers continue serving across a supervisor restart.
 * @satisfies multi-tenant spec FR-021 — in-flight runs survive a supervisor restart (workers persist).
 */

import { match } from "ts-pattern";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import { supervisorExitLog } from "./supervisor-exit.js";

export interface RestartBudget {
  readonly restartsInWindow: number;
  readonly windowStartedAt: number;
  readonly maxRestartsPerWindow: number;
  readonly windowMs: number;
}

export const initialRestartBudget = (
  maxRestartsPerWindow: number,
  windowMs: number,
  now: number,
): RestartBudget => ({
  restartsInWindow: 0,
  windowStartedAt: now,
  maxRestartsPerWindow,
  windowMs,
});

type SupervisorRestartDecision =
  | { readonly action: "restart"; readonly budget: RestartBudget }
  | { readonly action: "give-up"; readonly reason: "crash-loop"; readonly budget: RestartBudget };

/**
 * A clean exit is treated like a crash (PID 1 keeps the supervisor up), but an
 * exhausted window budget gives up so the pod exits and k8s recreates it with
 * backoff. Past the window, the counter resets.
 */
export const decideSupervisorRestart = (
  budget: RestartBudget,
  now: number,
): SupervisorRestartDecision => {
  if (now - budget.windowStartedAt >= budget.windowMs) {
    return {
      action: "restart",
      budget: { ...budget, restartsInWindow: 1, windowStartedAt: now },
    };
  }
  if (budget.restartsInWindow >= budget.maxRestartsPerWindow) {
    return { action: "give-up", reason: "crash-loop", budget };
  }
  return {
    action: "restart",
    budget: { ...budget, restartsInWindow: budget.restartsInWindow + 1 },
  };
};

/**
 * What one reap cycle left behind. `none-left` is the kernel's word (ECHILD) that
 * this process has no child, running or zombie; as PID 1 that covers every worker,
 * since orphans re-parent to it. `unknown` means that the reap cycle threw (an FFI
 * fault), so nothing is known about the children.
 */
export type ReapOutcome = "none-left" | "still-running" | "unknown";

export interface InitProcessPort {
  /**
   * Spawn the supervisor process; resolves its exit code when it exits. MUST NOT
   * reject: a rejection escapes the supervise loop and ends PID 1, SIGKILLing every
   * live worker. A non-start or an unattributable exit resolves an abnormal code.
   */
  readonly spawnSupervisor: () => { readonly exited: Promise<number | null> };
  /** Reap re-parented zombie children; PID 1 calls it on SIGCHLD. */
  readonly reapZombies: () => ReapOutcome;
  /** Pod shutdown has begun: a supervisor exit is expected and must not be answered with a restart. */
  readonly isTerminating: () => boolean;
  /**
   * Install a SIGCHLD handler, returning an uninstaller. The binary installs it
   * once for the process lifetime (`installProcessLifetimeReaper` in
   * main-thin-init.ts), so reaping continues while the workers drain after the loop has stopped.
   */
  readonly onSigchld: (handler: () => void) => () => void;
}

export interface ThinInitConfig {
  readonly maxRestartsPerWindow: number;
  readonly windowMs: number;
}

/**
 * Keep the supervisor alive within the crash-loop budget, never killing the
 * workers. Resolves when the budget is exhausted (the caller exits the pod) or when
 * the supervisor has exited during pod shutdown (the shutdown handler in
 * main-thin-init.ts then owns the wait for the workers and the exit).
 * The continuous SIGCHLD reaper belongs to the binary; this loop only reaps once
 * after each supervisor exit.
 */
export const runThinInit = async (
  proc: InitProcessPort,
  config: ThinInitConfig,
  now: () => number,
  logger?: LogPort,
): Promise<{ readonly stoppedReason: "crash-loop" | "shutdown" }> => {
  let budget = initialRestartBudget(config.maxRestartsPerWindow, config.windowMs, now());

  while (!proc.isTerminating()) {
    const child = proc.spawnSupervisor();
    const code = await child.exited;
    // Clear orphans that exited while the supervisor was down; live workers are
    // re-adopted by the next supervisor.
    proc.reapZombies();
    if (proc.isTerminating()) {
      // The supervisor cannot report its own kill or crash.
      if (code !== 0) logWithoutThrowing(logger, "warn", "[thin-init] supervisor exited abnormally during pod shutdown", supervisorExitLog("supervisor-shutdown-failed", { exitCode: code }));
      break;
    }

    const decision = decideSupervisorRestart(budget, now());
    budget = decision.budget;

    const stop = match(decision)
      .with({ action: "restart" }, (d) => {
        logger?.warn("[thin-init] supervisor exited; restarting (workers preserved)", supervisorExitLog("supervisor-restarting", {
          exitCode: code,
          restartsInWindow: d.budget.restartsInWindow,
        }));
        return false;
      })
      .with({ action: "give-up" }, () => {
        logger?.error("[thin-init] supervisor crash-loop budget exhausted; exiting pod", supervisorExitLog("supervisor-crash-loop", {
          exitCode: code,
          maxRestartsPerWindow: config.maxRestartsPerWindow,
          windowMs: config.windowMs,
        }));
        return true;
      })
      .exhaustive();

    if (stop) return { stoppedReason: "crash-loop" };
  }

  return { stoppedReason: "shutdown" };
};
