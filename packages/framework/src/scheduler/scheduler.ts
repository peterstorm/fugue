// CronScheduler — imperative shell over `nextFireAfter`.
// Must not import bullmq, ioredis or queue-bullmq/** (check-imports.ts).

import type { MarkerStore } from "../queue/types.js";
import type { TaskConfig, TaskRegistry, TaskRegistryStore } from "./types.js";
import { diffRegistry } from "./diff.js";
import { hasCycle } from "./cycle.js";
import { nextFireAfter } from "./next-fire.js";
import { fwLogger } from "../logger.js";
import { retryAsync } from "../shared/retry-async.js";

export interface CronScheduler {
  /** Arm, disarm and re-arm timers to match `reg`; a cyclic task is skipped with a warning. */
  reconcile(reg: TaskRegistry): void;

  /** After a task completes, enqueue dependents whose upstreams have all completed. */
  resolveDependents(taskId: string, triggeredAt: Date): Promise<void>;

  /** Cancel all active timers, await in-flight fires, and clear internal state. */
  stop(): Promise<void>;
}

export interface CronSchedulerOpts {
  /**
   * Enqueue a task. Must be idempotent on `(taskId, triggeredAt)`: the scheduler
   * redelivers pairs on failure recovery and dependent fan-out (BullMQ: jobId
   * `${task.id}-${triggeredAt.getTime()}`).
   */
  enqueue: (task: TaskConfig, triggeredAt: Date) => Promise<void>;
  /** Clock; defaults to `() => new Date()`. */
  now?: () => Date;
  /** Shared registry for cross-process `resolveDependents`; omitted, the reconciled local one. */
  registryStore?: TaskRegistryStore;
}

export function markerFiredKey(taskId: string): string {
  return `scheduler:${taskId}:fired`;
}

export function markerCompletedKey(taskId: string): string {
  return `scheduler:${taskId}:completed`;
}

/** A `CronScheduler` arming a timer per task's next fire (FR-064). */
export function createCronScheduler(
  markers: MarkerStore,
  opts: CronSchedulerOpts,
): CronScheduler {
  const { enqueue, now = () => new Date() } = opts;

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // Awaited on stop() for graceful shutdown.
  const inFlight = new Set<Promise<void>>();
  // Drives the exponential backoff; reset on any successful fire.
  const consecutiveFailures = new Map<string, number>();
  let activeRegistry: TaskRegistry = new Map();

  // Each fire re-reads the live task, so a config `reconcile` updated between
  // arm and fire wins over a stale closure; a removed task ends the chain.
  function onTimerFire(taskId: string): void {
    try {
      const current = activeRegistry.get(taskId);
      if (current === undefined) return;
      const triggeredAt = now();
      const p = handleFire(current, triggeredAt)
        .then(() => {
          consecutiveFailures.delete(current.id);
          const stillActive = activeRegistry.get(current.id);
          if (stillActive !== undefined) armNextFire(stillActive, triggeredAt);
        })
        .catch((err) => {
          fwLogger().error(`[CronScheduler] timer callback failed for "${current.id}":`, err);
          backOffAfterFailure(current.id);
        })
        .finally(() => { inFlight.delete(p); });
      inFlight.add(p);
    } catch (e) {
      fwLogger().error(`[CronScheduler] onTimerFire threw synchronously for "${taskId}":`, e);
      backOffAfterFailure(taskId);
    }
  }

  // A longer wait is made in steps: a timer asked for more fires at once.
  function armTimer(taskId: string, delayMs: number): void {
    const stepMs = Math.min(delayMs, MAX_TIMER_MS);
    const onStep = (): void =>
      stepMs < delayMs ? armTimer(taskId, delayMs - stepMs) : onTimerFire(taskId);
    timers.set(taskId, setTimeout(onStep, stepMs));
  }

  /** Arm the next cron fire after `after` (a re-arm), or after now (a first arm). */
  function armNextFire(task: TaskConfig, after?: Date): void {
    disarmTask(task.id);
    const nowDate = now();
    const from = after ?? nowDate;
    const next = nextFireAfter(task, from);
    if (!next.ok) {
      fwLogger().error(`[CronScheduler] Failed to parse cron "${task.cron}" after ${from.toISOString()}:`, next.error.cause);
      fwLogger().warn(`[CronScheduler] Task "${task.id}" will NOT be ${after === undefined ? "armed" : "re-armed"} — cron "${task.cron}" yielded no next date after ${from.toISOString()}`);
      return;
    }
    armTimer(task.id, Math.max(0, next.value.getTime() - nowDate.getTime()));
  }

  // A failed fire re-arms at an exponentially growing delay instead of the cron tick.
  function backOffAfterFailure(taskId: string): void {
    const failureCount = (consecutiveFailures.get(taskId) ?? 0) + 1;
    consecutiveFailures.set(taskId, failureCount);
    if (!activeRegistry.has(taskId)) return;
    disarmTask(taskId);
    const backoffMs = computeBackoffMs(failureCount);
    fwLogger().warn(
      `[CronScheduler] backing off task "${taskId}" by ${backoffMs}ms (consecutive failures: ${failureCount})`,
    );
    armTimer(taskId, backoffMs);
  }

  function disarmTask(id: string): void {
    const handle = timers.get(id);
    if (handle !== undefined) {
      clearTimeout(handle);
      timers.delete(id);
    }
  }

  async function handleFire(task: TaskConfig, triggeredAt: Date): Promise<void> {
    // Enqueue first, mark fired only on success. Both failures rethrow so the
    // caller applies the backoff rather than hammering every cron tick.
    try {
      await enqueue(task, triggeredAt);
    } catch (err) {
      fwLogger().error(`[CronScheduler] enqueue failed for task "${task.id}" — backing off:`, err);
      throw err;
    }

    try {
      await markers.set(markerFiredKey(task.id), markerTtlSeconds(task));
    } catch (err) {
      fwLogger().error(`[CronScheduler] markers.set(fired) failed for task "${task.id}":`, err);
      throw err;
    }
  }

  function reconcile(reg: TaskRegistry): void {
    const diff = diffRegistry(activeRegistry, reg);

    // A re-added task starts with a fresh backoff.
    for (const id of diff.remove) {
      disarmTask(id);
      consecutiveFailures.delete(id);
    }

    for (const task of [...diff.add, ...diff.update]) {
      if (hasCycle(task.id, reg)) {
        fwLogger().warn(`[CronScheduler] Skipping task "${task.id}" — dependency cycle detected`);
        continue;
      }
      armNextFire(task);
    }

    activeRegistry = reg;
  }

  async function resolveDependents(
    taskId: string,
    triggeredAt: Date,
  ): Promise<void> {
    const registry = opts.registryStore
      ? await opts.registryStore.getAll()
      : activeRegistry;

    if (registry.size === 0) {
      fwLogger().warn(
        `[CronScheduler] resolveDependents("${taskId}") called with empty registry — was reconcile() called first?`,
      );
      return;
    }
    const upstreamTask = registry.get(taskId);
    const completedTtl = upstreamTask ? markerTtlSeconds(upstreamTask) : 3600;
    try {
      await retryAsync(
        () => markers.set(markerCompletedKey(taskId), completedTtl),
        { maxAttempts: 3, baseDelayMs: 500, label: `CronScheduler markers.set(completed) task="${taskId}"` },
      );
    } catch (e) {
      fwLogger().error(
        `[CronScheduler] markers.set(completed) permanently failed for task "${taskId}" after 3 attempts — dependent chain abandoned:`,
        e,
      );
      return;
    }

    const dependentTasks = [...registry.values()].filter((task) => task.dependsOn?.includes(taskId));
    for (const dep of dependentTasks) {
      try {
        if (!dep.dependsOn || dep.dependsOn.length === 0) continue;

        let allDepsCompleted = true;
        for (const depId of dep.dependsOn) {
          const completed = await markers.exists(markerCompletedKey(depId));
          if (!completed) {
            allDepsCompleted = false;
            break;
          }
        }
        if (!allDepsCompleted) continue;

        // A failed exists() must not default to "not fired" (duplicate enqueues
        // across processes): skip this cycle instead.
        const firedResult = await markers.exists(markerFiredKey(dep.id))
          .catch((e) => {
            fwLogger().error(
              `[CronScheduler] markers.exists(fired) failed for "${dep.id}" — skipping enqueue this cycle:`,
              e instanceof Error ? e.message : e,
            );
            return "unknown" as const;
          });
        if (firedResult === "unknown" || firedResult === true) continue;

        try {
          await retryAsync(
            () => enqueue(dep, triggeredAt),
            { maxAttempts: 3, baseDelayMs: 500, label: `CronScheduler enqueue dependent "${dep.id}"` },
          );
        } catch (e) {
          fwLogger().error(`[CronScheduler] enqueue permanently failed for dependent "${dep.id}" — skipped:`, e);
          continue;
        }
        try {
          await retryAsync(
            () => markers.set(markerFiredKey(dep.id), markerTtlSeconds(dep)),
            { maxAttempts: 3, baseDelayMs: 500, label: `CronScheduler markers.set(fired) dependent "${dep.id}"` },
          );
        } catch (err) {
          // Already enqueued; a later cycle may re-enqueue (the marker store is the source of truth).
          fwLogger().error(
            `[CronScheduler] markers.set(fired) permanently failed for dependent "${dep.id}" (upstream "${taskId}", job already enqueued):`,
            err,
          );
        }
      } catch (err) {
        fwLogger().error(`[CronScheduler] resolveDependents failed for taskId="${taskId}", dep="${dep.id}":`, err);
      }
    }
  }

  async function stop(): Promise<void> {
    for (const handle of timers.values()) {
      clearTimeout(handle);
    }
    timers.clear();
    await Promise.allSettled([...inFlight]);
    consecutiveFailures.clear();
    activeRegistry = new Map();
  }

  return { reconcile, resolveDependents, stop };
}

/** A marker outlives the task's validity window by a 60s grace period. */
const markerTtlSeconds = (task: TaskConfig): number => Math.ceil(task.validForMs / 1000) + 60;

/** The longest delay `setTimeout` holds, about 25 days. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Backoff for the first consecutive failure; each further failure doubles it. */
export const BACKOFF_BASE_MS = 1_000;
/** Ceiling on backoff, bounding recovery latency after long outages. */
export const BACKOFF_CAP_MS = 30 * 60 * 1_000;

/** Backoff for the 1-indexed consecutive-failure count (`n < 1` clamps to 1). */
export function computeBackoffMs(failureCount: number): number {
  const n = Math.max(1, failureCount);
  return Math.min(BACKOFF_BASE_MS * Math.pow(2, n - 1), BACKOFF_CAP_MS);
}
