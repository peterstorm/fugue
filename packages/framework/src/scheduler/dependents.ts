// Enqueue the tasks a completed task was holding back.

import type { TaskConfig, TaskRegistry } from "./types.js";
import type { FirePorts } from "./fire-chain.js";
import { markerCompletedKey, markerFiredKey, markerTtlSeconds } from "./markers.js";
import { fwLogger } from "../logger.js";
import { retryAsync } from "../shared/retry-async.js";

type DependentPorts = Pick<FirePorts, "markers" | "enqueue">;

const RETRY = { maxAttempts: 3, baseDelayMs: 500 } as const;

/** Whether the completion was recorded; without it no dependent can be judged ready. */
async function recordCompleted({ markers }: DependentPorts, registry: TaskRegistry, taskId: string): Promise<boolean> {
  const task = registry.get(taskId);
  const ttlSeconds = task === undefined ? 3600 : markerTtlSeconds(task);
  try {
    await retryAsync(
      () => markers.set(markerCompletedKey(taskId), ttlSeconds),
      { ...RETRY, label: `CronScheduler markers.set(completed) task="${taskId}"` },
    );
    return true;
  } catch (e) {
    fwLogger().error(
      `[CronScheduler] markers.set(completed) permanently failed for task "${taskId}" after 3 attempts — dependent chain abandoned:`,
      e,
    );
    return false;
  }
}

/** Every upstream has completed, and the task has not fired. */
async function isReady({ markers }: DependentPorts, dep: TaskConfig): Promise<boolean> {
  for (const upstreamId of dep.dependsOn ?? []) {
    if (!(await markers.exists(markerCompletedKey(upstreamId)))) return false;
  }
  try {
    return !(await markers.exists(markerFiredKey(dep.id)));
  } catch (e) {
    // Not "not fired": that would enqueue twice across processes.
    fwLogger().error(
      `[CronScheduler] markers.exists(fired) failed for "${dep.id}" — skipping enqueue this cycle:`,
      e instanceof Error ? e.message : e,
    );
    return false;
  }
}

async function enqueueDependent(
  { markers, enqueue }: DependentPorts,
  dep: TaskConfig,
  upstreamId: string,
  triggeredAt: Date,
): Promise<void> {
  try {
    await retryAsync(
      () => enqueue(dep, triggeredAt),
      { ...RETRY, label: `CronScheduler enqueue dependent "${dep.id}"` },
    );
  } catch (e) {
    fwLogger().error(`[CronScheduler] enqueue permanently failed for dependent "${dep.id}" — skipped:`, e);
    return;
  }
  try {
    await retryAsync(
      () => markers.set(markerFiredKey(dep.id), markerTtlSeconds(dep)),
      { ...RETRY, label: `CronScheduler markers.set(fired) dependent "${dep.id}"` },
    );
  } catch (err) {
    // Already enqueued; a later cycle may re-enqueue (the marker store is the source of truth).
    fwLogger().error(
      `[CronScheduler] markers.set(fired) permanently failed for dependent "${dep.id}" (upstream "${upstreamId}", job already enqueued):`,
      err,
    );
  }
}

/** Record that `taskId` completed, then enqueue each dependent that was waiting only for it. */
export async function enqueueReadyDependents(
  ports: DependentPorts,
  registry: TaskRegistry,
  taskId: string,
  triggeredAt: Date,
): Promise<void> {
  if (!(await recordCompleted(ports, registry, taskId))) return;

  const dependents = [...registry.values()].filter((task) => task.dependsOn?.includes(taskId));
  for (const dep of dependents) {
    try {
      if (await isReady(ports, dep)) await enqueueDependent(ports, dep, taskId, triggeredAt);
    } catch (err) {
      fwLogger().error(`[CronScheduler] resolveDependents failed for taskId="${taskId}", dep="${dep.id}":`, err);
    }
  }
}
