// CronScheduler — keeps one fire chain per registered task.
// Must not import bullmq, ioredis or queue-bullmq/** (check-imports.ts).

import type { MarkerStore } from "../queue/types.js";
import type { TaskConfig, TaskRegistry, TaskRegistryStore } from "./types.js";
import { diffRegistry } from "./diff.js";
import { hasCycle } from "./cycle.js";
import { enqueueReadyDependents } from "./dependents.js";
import { createFireChain } from "./fire-chain.js";
import { fwLogger } from "../logger.js";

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

/** A `CronScheduler` arming a timer per task's next fire (FR-064). */
export function createCronScheduler(
  markers: MarkerStore,
  opts: CronSchedulerOpts,
): CronScheduler {
  const { enqueue, now = () => new Date(), registryStore } = opts;
  let activeRegistry: TaskRegistry = new Map();
  const chain = createFireChain({ markers, enqueue, now }, (taskId) => activeRegistry.get(taskId));

  function reconcile(reg: TaskRegistry): void {
    const diff = diffRegistry(activeRegistry, reg);
    diff.remove.forEach(chain.forget);

    for (const task of [...diff.add, ...diff.update]) {
      if (hasCycle(task.id, reg)) {
        fwLogger().warn(`[CronScheduler] Skipping task "${task.id}" — dependency cycle detected`);
        continue;
      }
      chain.arm(task);
    }

    activeRegistry = reg;
  }

  async function resolveDependents(taskId: string, triggeredAt: Date): Promise<void> {
    const registry = registryStore === undefined ? activeRegistry : await registryStore.getAll();
    if (registry.size === 0) {
      fwLogger().warn(
        `[CronScheduler] resolveDependents("${taskId}") called with empty registry — was reconcile() called first?`,
      );
      return;
    }
    await enqueueReadyDependents({ markers, enqueue }, registry, taskId, triggeredAt);
  }

  async function stop(): Promise<void> {
    await chain.stop();
    activeRegistry = new Map();
  }

  return { reconcile, resolveDependents, stop };
}
