// createBullMQBackend — QueueBackend adapter over BullMQ Queue/Worker.
// bullmq is imported only by queue-bullmq/** (check-imports.ts).

import type { ConnectionOptions as TlsOptions } from "node:tls";
import { Queue, Worker } from "bullmq";
import type { ConnectionOptions, DefaultJobOptions, KeepJobs, RedisOptions as BullRedisOptions } from "bullmq";
import Redis from "ioredis";
import type { RedisOptions } from "ioredis";
import type { JobLike } from "../state-machine/types.js";
import type {
  QueueBackend,
  QueueHandle,
  WorkerHandle,
  QueueOpts,
  WorkerOpts,
  EventLogOpts,
  JobRetention,
} from "../queue/types.js";
import { adaptBullMQJob } from "./job.js";
import { queueHandleOver } from "./queue-handle.js";
import { SILENCE_CHECKS, silenceDetecting } from "./silence.js";
import { answeringRedis, CLOSE_CHECKS, closeOrDrop, closeWorker } from "./worker-close.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

/** Redis connection inputs accepted by the BullMQ infrastructure adapter. */
type ConnectionInput = string | { readonly host: string; readonly port: number };

/**
 * Only what a connection input can hold. BullMQ and ioredis type some of the
 * other options differently, and consumers compile this source with their versions.
 */
type ParsedConnection = { readonly host: string; readonly port: number } & Pick<RedisOptions, "username" | "password" | "db"> & {
  readonly tls?: TlsOptions;
};

/** Parse a Redis URL, keeping credentials, database and TLS. */
export const __parseConnection = (connection: ConnectionInput): ParsedConnection => {
  if (typeof connection !== "string") return connection;

  const url = new URL(connection);
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
    throw new RangeError(`Redis connection URL must use redis: or rediss:, got ${url.protocol}`);
  }
  const dbSegment = url.pathname.slice(1);
  const db = dbSegment === "" ? undefined : Number(dbSegment);
  if (db !== undefined && (!Number.isInteger(db) || db < 0)) {
    throw new RangeError(`Redis connection URL has an invalid database index: ${url.pathname}`);
  }

  return {
    host: url.hostname,
    port: Number(url.port || "6379"),
    ...(url.username === "" ? {} : { username: decodeURIComponent(url.username) }),
    ...(url.password === "" ? {} : { password: decodeURIComponent(url.password) }),
    ...(db === undefined ? {} : { db }),
    ...(url.protocol === "rediss:" ? { tls: {} } : {}),
  };
};

/** Error-event handlers contain failures; a throwing logger cannot reopen them. */
const logErrorWithoutThrowing = (message: string, error: unknown): void =>
  logFrameworkWithoutThrowing("error", message, error);

/**
 * Invoke a user failure handler inside a promise boundary. Deferred, because
 * `Promise.resolve(handler())` would let a synchronous throw escape.
 */
export const __dispatchFailureHandler = (
  handler: () => Promise<void> | void,
  report: (error: Error) => void,
): void => {
  void Promise.resolve()
    .then(handler)
    .catch((error) => {
      report(error instanceof Error ? error : new Error(safeErrorMessage(error)));
    });
};

/** BullMQ would accept `0`, `1.5` or `NaN` for these counts and misbehave. */
const assertPositiveInteger = (field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    throw new RangeError(`${field} must be a finite integer >= 1, got ${value}`);
  }
};

const assertNonNegativeInteger = (field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new RangeError(`${field} must be a finite integer >= 0, got ${value}`);
  }
};

/**
 * Default retention for finished jobs (#230): BullMQ keeps completed and failed
 * jobs forever unless told otherwise, so lock-contention wakeups grow Redis
 * without bound. A count bounds the set regardless of traffic; a caller may
 * override it per queue through `QueueOpts`.
 */
export const DEFAULT_REMOVE_ON_COMPLETE = 1_000;
export const DEFAULT_REMOVE_ON_FAIL = 1_000;

const retentionOf = (field: string, value: JobRetention): boolean | number | KeepJobs => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    assertNonNegativeInteger(field, value);
    return value;
  }
  assertNonNegativeInteger(`${field}.age`, value.age);
  assertNonNegativeInteger(`${field}.count`, value.count);
  if (value.age !== undefined) {
    return { age: value.age, ...(value.count !== undefined ? { count: value.count } : {}) };
  }
  if (value.count !== undefined) return { count: value.count };
  throw new RangeError(`${field} must name an age or a count`);
};

/** The queue's `defaultJobOptions`: attempts plus bounded retention (#230). */
export const __defaultJobOptionsOf = (opts: QueueOpts | undefined): DefaultJobOptions => ({
  ...(opts?.defaultAttempts !== undefined ? { attempts: opts.defaultAttempts } : {}),
  removeOnComplete: retentionOf("removeOnComplete", opts?.removeOnComplete ?? DEFAULT_REMOVE_ON_COMPLETE),
  removeOnFail: retentionOf("removeOnFail", opts?.removeOnFail ?? DEFAULT_REMOVE_ON_FAIL),
});

// `any` for BullMQ internals; the public API is typed via QueueHandle<S, C>.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQueue = Queue<any, any, string>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyWorker = Worker<any>;
/** Events only, so nothing closes a worker past `closeWorker`. */
type WorkerEvents = Pick<AnyWorker, "on" | "emit">;

/** Shared connection plus every queue/worker, so `close()` can wait on all of them. */
interface BullBackendState {
  /** Shared ioredis connection for adaptBullMQJob's XADD/XRANGE. */
  readonly redis: Redis;
  readonly bullConnection: ConnectionOptions;
  readonly eventLogOpts: EventLogOpts | undefined;
  /** One closer per queue and per worker; every call for the same object shares one close. */
  readonly queueClosers: Set<() => Promise<void>>;
  readonly workerClosers: Set<() => Promise<void>>;
  closed: boolean;
}

type FailedHandler = (id: string, err: unknown, attempts: number, max: number) => Promise<void> | void;
type ExhaustedHandler = (id: string, err: unknown, attempts: number) => Promise<void> | void;

const closeOnce = (close: () => Promise<void>): (() => Promise<void>) => {
  let closing: Promise<void> | undefined;
  return () => (closing ??= close());
};

const openQueue = (
  state: BullBackendState,
  name: string,
  defaultJobOptions: DefaultJobOptions,
): { readonly queue: AnyQueue; readonly close: () => Promise<void> } => {
  const queue: AnyQueue = new Queue(name, {
    connection: state.bullConnection,
    defaultJobOptions,
  });

  // BullMQ re-emits its internal connection's failures as "error" on the Queue;
  // unhandled, that crashes the process with ERR_UNHANDLED_ERROR.
  queue.on("error", (err) => {
    logErrorWithoutThrowing(`[BullMQ] Queue "${name}" error:`, err);
  });

  const close = closeOnce(() =>
    closeOrDrop(
      {
        describe: () => `Queue "${name}"`,
        close: () => queue.close(),
        drop: () =>
          void queue.disconnect().catch((error) => {
            logErrorWithoutThrowing(`[BullMQ] Queue "${name}" disconnect after close failed:`, error);
          }),
      },
      () => false,
      CLOSE_CHECKS,
    ));
  state.queueClosers.add(close);
  return { queue, close };
};

/** A producer's handle over a new queue the backend tracks for `close()`. */
const createQueueOn = <S, C>(state: BullBackendState, name: string, opts?: QueueOpts): QueueHandle<S, C> => {
  assertPositiveInteger("defaultAttempts", opts?.defaultAttempts);
  const defaultJobOptions = __defaultJobOptionsOf(opts);
  const { queue, close } = openQueue(state, name, defaultJobOptions);
  return { ...queueHandleOver<S, C>(queue, name), close };
};

// One "failed" listener dispatching to the handler lists, read at failure
// time so handlers registered after start still fire.
const dispatchWorkerFailures = (
  worker: WorkerEvents,
  name: string,
  failedHandlers: readonly FailedHandler[],
  exhaustedHandlers: readonly ExhaustedHandler[],
): void => {
  worker.on("failed", (job, error) => {
    if (!job?.id) {
      worker.emit(
        "error",
        new Error(`[BullMQ] "failed" event with no job id on queue "${name}"`),
      );
      return;
    }
    const id = job.id;
    const attemptsMade = job.attemptsMade ?? 1;
    const max = job.opts?.attempts ?? 1;

    const reportHandlerFailure = (handlerError: Error): void => {
      worker.emit("error", handlerError);
    };
    if (attemptsMade >= max) {
      for (const handler of exhaustedHandlers) {
        __dispatchFailureHandler(
          () => handler(id, error, attemptsMade),
          reportHandlerFailure,
        );
      }
    } else {
      for (const handler of failedHandlers) {
        __dispatchFailureHandler(
          () => handler(id, error, attemptsMade, max),
          reportHandlerFailure,
        );
      }
    }
  });
};

/** Start a tracked worker; `close` lets its running jobs finish when Redis is there. */
const openWorker = <S, C>(
  state: BullBackendState,
  name: string,
  process: (job: JobLike<S, unknown, C>) => Promise<void>,
  concurrency: number,
): { readonly worker: WorkerEvents; readonly close: () => Promise<void> } => {
  let runningJobs = 0;
  const worker: AnyWorker = new Worker<{ state: S; context: C }>(
    name,
    async (bullJob) => {
      runningJobs += 1;
      try {
        await process(adaptBullMQJob(bullJob, state.redis, name, state.eventLogOpts));
      } finally {
        runningJobs -= 1;
      }
    },
    { connection: state.bullConnection, concurrency },
  );

  // Without a listener, an internal worker error would crash the process.
  worker.on("error", (err) => {
    logErrorWithoutThrowing("[BullMQ] Worker internal error:", err);
  });

  const close = closeOnce(() =>
    closeWorker(worker, {
      queueName: name,
      probeRedis: answeringRedis(state.redis),
      runningJobs: () => runningJobs,
      checks: CLOSE_CHECKS,
    }));
  state.workerClosers.add(close);
  return { worker, close };
};

const createWorkerOn = <S, C>(
  state: BullBackendState,
  name: string,
  process: (job: JobLike<S, unknown, C>) => Promise<void>,
  opts?: WorkerOpts,
): WorkerHandle => {
  assertPositiveInteger("concurrency", opts?.concurrency);

  const { worker, close } = openWorker(state, name, process, opts?.concurrency ?? 1);

  const failedHandlers: FailedHandler[] = [];
  const exhaustedHandlers: ExhaustedHandler[] = [];
  dispatchWorkerFailures(worker, name, failedHandlers, exhaustedHandlers);

  return {
    onFailed(handler: FailedHandler): void {
      failedHandlers.push(handler);
    },

    onExhausted(handler: ExhaustedHandler): void {
      exhaustedHandlers.push(handler);
    },

    onError(handler: (err: Error) => void): void {
      worker.on("error", handler);
    },

    close,
  };
};

// Wrap each rejected close in a labelled error (cause preserved).
const closeFailures = (label: string, results: readonly PromiseSettledResult<unknown>[]): Error[] => {
  const errors: Error[] = [];
  for (const r of results) {
    if (r.status === "rejected") {
      const e = r.reason instanceof Error ? r.reason : new Error(String(r.reason));
      errors.push(new Error(`${label} failed: ${e.message}`, { cause: e }));
    }
  }
  return errors;
};

/** quit() flushes pending commands, then closes; one that finds the connection already closed is done. */
const quitSharedRedis = async (redis: Redis): Promise<void> => {
  if (redis.status === "end") return;
  const quit = async (): Promise<void> => {
    try {
      await redis.quit();
    } catch (error) {
      redis.disconnect();
      if (!(error instanceof Error && error.message === "Connection is closed.")) throw error;
    }
  };
  await closeOrDrop(
    { describe: () => "Shared Redis connection", close: quit, drop: () => redis.disconnect() },
    () => false,
    CLOSE_CHECKS,
  );
};

const closeBackend = async (state: BullBackendState): Promise<void> => {
  if (state.closed) return;
  state.closed = true;

  // Partial failures surface as one AggregateError, so a half-failed shutdown is visible.
  const errors: Error[] = [];

  // Workers first: while Redis is there, running jobs settle before queues go away.
  const workerResults = await Promise.allSettled([...state.workerClosers].map((close) => close()));
  errors.push(...closeFailures("Worker close", workerResults));

  // Every queue and the shared client has its own connection: close them together, so give-up times do not add up.
  const [queueResults, quitResults] = await Promise.all([
    Promise.allSettled([...state.queueClosers].map((close) => close())),
    Promise.allSettled([quitSharedRedis(state.redis)]),
  ]);
  errors.push(...closeFailures("Queue close", queueResults), ...closeFailures("Redis quit", quitResults));

  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `[BullMQ] close() encountered ${errors.length} partial failure(s); see .errors for details`,
    );
  }
};

/**
 * A `QueueBackend` over BullMQ (FR-045, FR-047).
 *
 * @param connection  Redis URL or `{ host, port }`.
 * @param eventLogOpts  Options for the per-job Redis Stream event log (AD-3).
 */
export function createBullMQBackend(
  connection: ConnectionInput,
  eventLogOpts?: EventLogOpts,
): QueueBackend {
  const parsed = __parseConnection(connection);
  const Connector = silenceDetecting(SILENCE_CHECKS);

  const redis = new Redis({
    ...parsed,
    Connector,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: false,
  });

  // An unhandled ioredis "error" would crash the process.
  redis.on("error", (err) => {
    logErrorWithoutThrowing("[BullMQ] Shared Redis connection error:", err);
  });

  const state: BullBackendState = {
    redis,
    // BullMQ 5 can bring its own ioredis. The connector contract is the same, but
    // TypeScript tells the two copies of its class apart.
    bullConnection: { ...parsed, Connector: Connector as unknown as NonNullable<BullRedisOptions["Connector"]> },
    eventLogOpts,
    queueClosers: new Set(),
    workerClosers: new Set(),
    closed: false,
  };

  return {
    createQueue: <S, C>(name: string, opts?: QueueOpts) => createQueueOn<S, C>(state, name, opts),
    createWorker: <S, C>(
      name: string,
      process: (job: JobLike<S, unknown, C>) => Promise<void>,
      opts?: WorkerOpts,
    ) => createWorkerOn<S, C>(state, name, process, opts),
    close: () => closeBackend(state),
  };
}
