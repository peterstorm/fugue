// The producer's QueueHandle over a BullMQ queue, written against the narrow
// slice of `Queue` it drives so the enqueue contract (a fresh run is stored
// at the genesis ordinal, through `enqueuedJobData`) is pinned with a plain
// fake queue and no Redis. Internal to queue-bullmq: no barrel re-exports it.

import type { JobsOptions } from "bullmq";
import type { EnqueueOpts, QueueHandle } from "../queue/types.js";
import { enqueuedJobData } from "./job.js";

/** The slice of a BullMQ `Queue` a QueueHandle drives; a real `Queue` satisfies it. */
export type BullQueuePort = {
  readonly add: (id: string, data: unknown, opts: JobsOptions) => Promise<unknown>;
  readonly drain: () => Promise<void>;
  readonly close: () => Promise<void>;
};

/** The QueueHandle `createQueue` hands a producer, over `queue` named `name`. */
export const queueHandleOver = <S, C>(queue: BullQueuePort, name: string): QueueHandle<S, C> => ({
  async enqueue(id: string, data: { state: S; context: C }, opts?: EnqueueOpts): Promise<void> {
    try {
      // An enqueue is a fresh run at the genesis ordinal (enqueuedJobData).
      await queue.add(id, enqueuedJobData(data), {
        priority: opts?.priority,
        delay: opts?.delayMs,
        attempts: opts?.attempts,
        jobId: opts?.jobId,
        // Dedup: BullMQ rejects a duplicate jobId only while the original
        // is still in waiting/delayed/active state. Once the original
        // completes/fails and is removed (per BullMQ retention), a
        // re-enqueue with the same jobId is accepted as a fresh job.
      });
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
