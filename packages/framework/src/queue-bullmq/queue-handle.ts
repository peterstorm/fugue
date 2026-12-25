// The producer's QueueHandle over the narrow slice of a BullMQ `Queue` it
// drives, so the enqueue contract (a fresh run at genesis) is testable with a
// plain fake and no Redis.

import type { JobsOptions } from "bullmq";
import type { EnqueueOpts, QueueHandle } from "../queue/types.js";
import { enqueuedJobData } from "./job.js";

/** The slice of a BullMQ `Queue` a QueueHandle drives; a real `Queue` satisfies it. */
export type BullQueuePort = {
  readonly add: (id: string, data: unknown, opts: JobsOptions) => Promise<unknown>;
  readonly drain: () => Promise<void>;
  readonly close: () => Promise<void>;
};

/**
 * Only the options the caller set: BullMQ copies them over the queue's defaults,
 * so a present `attempts: undefined` would erase `defaultAttempts`.
 */
const jobOptionsOf = ({ priority, delayMs, attempts, jobId }: EnqueueOpts = {}): JobsOptions => ({
  ...(priority !== undefined ? { priority } : {}),
  ...(delayMs !== undefined ? { delay: delayMs } : {}),
  ...(attempts !== undefined ? { attempts } : {}),
  // BullMQ ignores an add while a job with this jobId is still in Redis, finished or not.
  ...(jobId !== undefined ? { jobId } : {}),
});

/** The QueueHandle `createQueue` hands a producer, over `queue` named `name`. */
export const queueHandleOver = <S, C>(queue: BullQueuePort, name: string): QueueHandle<S, C> => ({
  async enqueue(id: string, data: { state: S; context: C }, opts?: EnqueueOpts): Promise<void> {
    try {
      await queue.add(id, enqueuedJobData(data), jobOptionsOf(opts));
    } catch (err) {
      throw new Error(
        `[BullMQ] enqueue failed for queue "${name}" job "${id}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  },

  async drain(): Promise<void> {
    await queue.drain();
  },

  async close(): Promise<void> {
    await queue.close();
  },
});
