// Closing a BullMQ worker without waiting for a Redis that is gone.

import { logFrameworkWithoutThrowing } from "../logger.js";

/** The part of BullMQ's `Worker` this needs. `force` skips running jobs and drops the connections. */
export interface ClosableWorker {
  readonly close: (force?: boolean) => Promise<void>;
}

export interface WorkerCloseOpts {
  readonly queueName: string;
  readonly isRedisConnected: () => boolean;
  readonly runningJobs: () => number;
  /** How often to check whether the close still has something to wait for. */
  readonly checkEveryMs: number;
  /** Checks in a row that find nothing to wait for before the close is given up. */
  readonly maxIdleChecks: number;
}

/** Five seconds: a close with no job left to finish takes milliseconds. */
export const WORKER_CLOSE_CHECKS = { checkEveryMs: 250, maxIdleChecks: 20 } as const;

/** Rejects once the close has had nothing to wait for during `maxIdleChecks` checks in a row. */
const watchForStall = (opts: WorkerCloseOpts): { readonly stalled: Promise<never>; readonly stop: () => void } => {
  let idleChecks = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setInterval(() => {
      const waitingForJobs = opts.isRedisConnected() && opts.runningJobs() > 0;
      idleChecks = waitingForJobs ? 0 : idleChecks + 1;
      if (idleChecks < opts.maxIdleChecks) return;
      clearInterval(timer);
      reject(new Error(`[BullMQ] Worker for queue "${opts.queueName}" did not finish closing; Redis was probably lost`));
    }, opts.checkEveryMs);
  });
  return { stalled, stop: () => clearInterval(timer) };
};

/**
 * Let running jobs finish, then close, as long as Redis is there.
 *
 * BullMQ's own close never settles while its connection is retrying. Without
 * Redis a running job cannot store its result either, so the worker is closed at
 * once and BullMQ delivers the job again. If Redis goes away during the close,
 * this rejects instead of waiting for it.
 */
export const closeWorker = async (worker: ClosableWorker, opts: WorkerCloseOpts): Promise<void> => {
  if (!opts.isRedisConnected()) {
    logFrameworkWithoutThrowing(
      "warn",
      `[BullMQ] Closing the worker for queue "${opts.queueName}" without Redis; running jobs that will be delivered again: ${opts.runningJobs()}`,
    );
    return worker.close(true);
  }

  const watch = watchForStall(opts);
  try {
    await Promise.race([worker.close(), watch.stalled]);
  } finally {
    watch.stop();
  }
};
