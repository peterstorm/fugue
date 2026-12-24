// Closing BullMQ and ioredis objects without waiting forever for a Redis that is gone.

import { logFrameworkWithoutThrowing } from "../logger.js";

export interface CloseChecks {
  /** How often to look whether the close still has something to wait for. */
  readonly everyMs: number;
  /** Looks in a row that find nothing to wait for before the close is given up. */
  readonly maxIdle: number;
  /** Looks to give a connection that is starting or reconnecting before it counts as gone. */
  readonly maxReconnect: number;
}

/** One second to reconnect; five for a close that normally takes milliseconds. */
export const CLOSE_CHECKS: CloseChecks = { everyMs: 250, maxIdle: 20, maxReconnect: 4 };

export interface Closable {
  /** Names the object in the error, evaluated when the close is given up. */
  readonly describe: () => string;
  readonly close: () => Promise<unknown>;
  /** Drop the connections at once. Without this they keep retrying, and keep the process alive. */
  readonly drop: () => void;
}

/**
 * Close `target`, waiting as long as `isBusy` says there is work to wait for.
 * When it has said no for `maxIdle` checks in a row and the close is still
 * pending, drop the connections and reject.
 */
export const closeOrDrop = (target: Closable, isBusy: () => boolean, checks: CloseChecks): Promise<void> =>
  new Promise((resolve, reject) => {
    let idle = 0;
    const timer = setInterval(() => {
      idle = isBusy() ? 0 : idle + 1;
      if (idle < checks.maxIdle) return;
      clearInterval(timer);
      target.drop();
      reject(new Error(`[BullMQ] ${target.describe()} did not finish closing; its connections were dropped`));
    }, checks.everyMs);
    target.close().finally(() => clearInterval(timer)).then(() => resolve(), reject);
  });

/** The part of an ioredis client that tells whether Redis is there. */
export interface PingableRedis {
  readonly status: string;
  readonly ping: () => Promise<unknown>;
}

/**
 * Whether Redis is connected and answered the ping sent on an earlier look. A
 * connection can stay open to a Redis that has gone silent, so its status alone
 * does not tell. The first look trusts the status.
 */
export const answeringRedis = (redis: PingableRedis): (() => boolean) => {
  let awaitingReply = false;
  return () => {
    if (redis.status !== "ready") return false;
    if (awaitingReply) return false;
    awaitingReply = true;
    const answered = (): void => { awaitingReply = false; };
    redis.ping().then(answered, answered);
    return true;
  };
};

/** What closing needs of BullMQ's `Worker`. `force` skips running jobs and drops the connections. */
export interface ClosableWorker {
  readonly close: (force?: boolean) => Promise<void>;
  readonly disconnect: () => Promise<void>;
}

export interface WorkerCloseOpts {
  readonly queueName: string;
  /** Asked once per check: `answeringRedis` sends a ping each time. */
  readonly isRedisConnected: () => boolean;
  readonly runningJobs: () => number;
  readonly checks: CloseChecks;
}

const connectsInTime = async ({ isRedisConnected, checks }: WorkerCloseOpts): Promise<boolean> => {
  for (let look = 0; look <= checks.maxReconnect; look += 1) {
    if (look > 0) await new Promise((resolve) => setTimeout(resolve, checks.everyMs));
    if (isRedisConnected()) return true;
  }
  return false;
};

/**
 * Let running jobs finish, then close, as long as Redis is there.
 *
 * BullMQ's own close never settles while its connection is retrying. Without
 * Redis a running job cannot store its result either, so the worker is closed by
 * force and the job is left to BullMQ's stalled-job check, which delivers it
 * again, or fails it when it had stalled before.
 *
 * Rejects when the close stays pending while Redis is away or no job is running.
 */
export const closeWorker = async (worker: ClosableWorker, opts: WorkerCloseOpts): Promise<void> => {
  const { queueName, isRedisConnected, runningJobs, checks } = opts;
  if (!(await connectsInTime(opts))) {
    logFrameworkWithoutThrowing(
      "warn",
      `[BullMQ] Closing the worker for queue "${queueName}" without Redis; running jobs left to the stalled-job check: ${runningJobs()}`,
    );
    return worker.close(true);
  }

  return closeOrDrop(
    {
      describe: () => `Worker for queue "${queueName}" (running jobs: ${runningJobs()})`,
      close: () => worker.close(),
      // Not awaited: BullMQ waits here for the same event its close is missing.
      drop: () => void worker.disconnect().catch(() => {}),
    },
    () => isRedisConnected() && runningJobs() > 0,
    checks,
  );
};
