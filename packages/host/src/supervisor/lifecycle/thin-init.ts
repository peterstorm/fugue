/**
 * thin-init: the minimal PID 1 for the multi-tenant pod (AD-2). It parents the
 * supervisor and restarts it on any exit (within a crash-loop budget), so a
 * supervisor restart does not kill the workers: they are re-parented to PID 1 and
 * the new supervisor re-adopts them from the registry (multi-tenant spec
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
import type { LogPort } from "../../ports.js";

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

export interface InitProcessPort {
  /**
   * Spawn the supervisor process; resolves its exit code when it exits. MUST NOT
   * reject: a rejection escapes the supervise loop and ends PID 1, SIGKILLing every
   * live worker. A non-start or an unattributable exit resolves an abnormal code.
   */
  readonly spawnSupervisor: () => { readonly exited: Promise<number | null> };
  /** Reap re-parented zombie children; PID 1 calls it on SIGCHLD. */
  readonly reapZombies: () => void;
  /**
   * Install a SIGCHLD handler, returning an uninstaller. The binary installs it
   * once for the process lifetime (`installProcessLifetimeReaper` in
   * main-thin-init.ts), so reaping continues through the post-give-up grace window.
   */
  readonly onSigchld: (handler: () => void) => () => void;
}

export interface ThinInitConfig {
  readonly maxRestartsPerWindow: number;
  readonly windowMs: number;
}

/**
 * Keep the supervisor alive within the crash-loop budget, never killing the
 * workers. Resolves only when the budget is exhausted (the caller exits the pod).
 * The continuous SIGCHLD reaper belongs to the binary; this loop only reaps once
 * after each supervisor exit.
 */
export const runThinInit = async (
  proc: InitProcessPort,
  config: ThinInitConfig,
  now: () => number,
  logger?: LogPort,
): Promise<{ readonly stoppedReason: "crash-loop" }> => {
  let budget = initialRestartBudget(config.maxRestartsPerWindow, config.windowMs, now());

  // eslint-disable-next-line no-constant-condition
  for (;;) {
    const child = proc.spawnSupervisor();
    const code = await child.exited;
    // Clear orphans that exited while the supervisor was down; live workers are
    // re-adopted by the next supervisor.
    proc.reapZombies();

    const decision = decideSupervisorRestart(budget, now());
    budget = decision.budget;

    const stop = match(decision)
      .with({ action: "restart" }, (d) => {
        logger?.warn("[thin-init] supervisor exited; restarting (workers preserved)", {
          exitCode: code,
          restartsInWindow: d.budget.restartsInWindow,
        });
        return false;
      })
      .with({ action: "give-up" }, () => {
        logger?.error("[thin-init] supervisor crash-loop budget exhausted; exiting pod", {
          exitCode: code,
          maxRestartsPerWindow: config.maxRestartsPerWindow,
          windowMs: config.windowMs,
        });
        return true;
      })
      .exhaustive();

    if (stop) break;
  }

  return { stoppedReason: "crash-loop" };
};
