/** An in-process QueueBackend that drains on enqueue and reports every lost delivery at close. */

import { createInMemoryBackend } from "@fuguejs/framework";
import type { QueueBackend } from "@fuguejs/framework";

/**
 * The in-process QueueBackend: delivers each enqueued job to the started
 * worker. The framework's in-memory backend runs jobs only when its queue is
 * drained, so every enqueue here schedules a drain of its queue `delayMs`
 * (default 0) later, on a timer, as a real queue hands a job to its worker
 * outside the producer's call. One queue's drains run one after another, so
 * the worker's concurrency is never multiplied by overlapping drains. A delay
 * defers the drain only, not the job's visibility: an earlier drain of the same
 * queue may deliver a delayed job sooner. Closing the backend cancels every
 * pending drain.
 *
 * Nothing awaits a timer-fired delivery, so a delivery whose drain rejects is
 * kept in `deliveryErrors` rather than left an unhandled rejection a later test
 * could be blamed for, and `close()` rejects with every one of them: the world
 * that owns the backend reports the lost job in its own teardown. A drain its
 * caller started itself rejects to that caller, as before.
 */
export type InProcessQueueBackend = QueueBackend & {
  /** Every timer-fired delivery that failed, in failure order. */
  readonly deliveryErrors: readonly unknown[];
};

/** The in-process backend over `inner` (the framework's in-memory backend unless given). */
export const createInProcessQueueBackend = (inner: QueueBackend = createInMemoryBackend()): InProcessQueueBackend => {
  const drains = new Map<string, Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const deliveryErrors: unknown[] = [];
  let failuresReported = false;
  /** Runs `drain` after the queue's previous drain settles, whatever its outcome (a rejection is its own caller's). */
  const drainInTurn = (name: string, drain: () => Promise<void>): Promise<void> => {
    const next = (drains.get(name) ?? Promise.resolve()).then(drain, drain);
    drains.set(name, next);
    return next;
  };
  return {
    createQueue: (name, opts) => {
      const handle = inner.createQueue(name, opts);
      const drain = (): Promise<void> => drainInTurn(name, () => handle.drain());
      return {
        enqueue: async (id, data, enqueueOpts) => {
          await handle.enqueue(id, data, enqueueOpts);
          const timer = setTimeout(() => {
            timers.delete(timer);
            drain().catch((failure: unknown) => {
              deliveryErrors.push(failure);
            });
          }, enqueueOpts?.delayMs ?? 0);
          timers.add(timer);
        },
        drain,
        close: () => handle.close(),
      };
    },
    createWorker: (name, process, opts) => inner.createWorker(name, process, opts),
    deliveryErrors,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await inner.close();
      // Reported once: a repeated close resolves, as the QueueBackend contract has it.
      if (deliveryErrors.length > 0 && !failuresReported) {
        failuresReported = true;
        throw new AggregateError(deliveryErrors, `${deliveryErrors.length} queued job delivery(ies) failed: each job was lost`);
      }
    },
  };
};
