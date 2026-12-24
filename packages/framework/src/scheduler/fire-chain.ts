// A task's chain of fires: wait for the cron time, enqueue, wait for the next.

import type { MarkerStore } from "../queue/types.js";
import type { TaskConfig } from "./types.js";
import { markerFiredKey, markerTtlSeconds } from "./markers.js";
import { nextFireAfter } from "./next-fire.js";
import { createTaskTimers } from "./task-timers.js";
import { fwLogger } from "../logger.js";

export interface FirePorts {
  readonly markers: MarkerStore;
  readonly enqueue: (task: TaskConfig, triggeredAt: Date) => Promise<void>;
  readonly now: () => Date;
}

export interface FireChain {
  /** Wait for the task's next cron time, in place of any earlier wait. */
  arm(task: TaskConfig): void;
  /** End the task's chain and forget its failures. */
  forget(taskId: string): void;
  /** End every chain and await the fires under way. */
  stop(): Promise<void>;
}

/** Backoff for the first consecutive failure; each further failure doubles it. */
export const BACKOFF_BASE_MS = 1_000;
/** Ceiling on backoff, bounding recovery latency after long outages. */
export const BACKOFF_CAP_MS = 30 * 60 * 1_000;

/** Backoff for the 1-indexed consecutive-failure count (`n < 1` clamps to 1). */
export function computeBackoffMs(failureCount: number): number {
  const n = Math.max(1, failureCount);
  return Math.min(BACKOFF_BASE_MS * Math.pow(2, n - 1), BACKOFF_CAP_MS);
}

/**
 * Enqueue first, mark fired only on success. Both failures rethrow so the
 * caller applies the backoff rather than hammering every cron tick.
 */
async function enqueueAndMark({ markers, enqueue }: FirePorts, task: TaskConfig, triggeredAt: Date): Promise<void> {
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

/**
 * Each fire reads the task again through `liveTask`, so a config changed
 * between arm and fire wins; a removed task ends its chain.
 */
export function createFireChain(
  ports: FirePorts,
  liveTask: (taskId: string) => TaskConfig | undefined,
): FireChain {
  const timers = createTaskTimers(ports.now, fire);
  // Drives the exponential backoff; reset on any successful fire.
  const consecutiveFailures = new Map<string, number>();

  function arm(task: TaskConfig, after: Date = ports.now()): void {
    timers.disarm(task.id);
    const next = nextFireAfter(task, after);
    if (next.ok) timers.armAt(task.id, next.value);
    else fwLogger().error(`[CronScheduler] Task "${task.id}" will NOT be armed: cron "${task.cron}" yields no time after ${after.toISOString()}:`, next.error.cause);
  }

  async function fire(taskId: string, dueAt?: Date): Promise<void> {
    try {
      const task = liveTask(taskId);
      if (task === undefined) return;
      const triggeredAt = ports.now();
      await enqueueAndMark(ports, task, triggeredAt);
      consecutiveFailures.delete(taskId);
      const live = liveTask(taskId);
      // A timer can wake before the clock reads the due time: never arm that time twice.
      if (live !== undefined) arm(live, dueAt !== undefined && dueAt > triggeredAt ? dueAt : triggeredAt);
    } catch (err) {
      fwLogger().error(`[CronScheduler] timer callback failed for "${taskId}":`, err);
      backOffAfterFailure(taskId);
    }
  }

  // A failed fire re-arms at an exponentially growing delay instead of the cron tick.
  function backOffAfterFailure(taskId: string): void {
    const failureCount = (consecutiveFailures.get(taskId) ?? 0) + 1;
    consecutiveFailures.set(taskId, failureCount);
    if (liveTask(taskId) === undefined) return;
    const backoffMs = computeBackoffMs(failureCount);
    fwLogger().warn(
      `[CronScheduler] backing off task "${taskId}" by ${backoffMs}ms (consecutive failures: ${failureCount})`,
    );
    timers.armAfter(taskId, backoffMs);
  }

  return {
    arm: (task) => arm(task),
    forget: (taskId) => {
      timers.disarm(taskId);
      consecutiveFailures.delete(taskId);
    },
    stop: async () => {
      await timers.stop();
      consecutiveFailures.clear();
    },
  };
}
