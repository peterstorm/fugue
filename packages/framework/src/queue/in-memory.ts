// In-memory QueueBackend, adaptInMemoryJob, and MarkerStore.
// Must not import bullmq, ioredis or queue-bullmq/** (check-imports.ts).

import type { JobLike, RecordedEvent } from "../state-machine/types.js";
import type { JobSeed } from "../state-machine/job-seed.js";
import {
  createInMemoryJob,
  type InMemoryJob,
  type InMemoryJobOptions,
} from "./in-memory-job.js";
import { fwLogger, logFrameworkWithoutThrowing } from "../logger.js";
import type {
  QueueBackend,
  QueueHandle,
  WorkerHandle,
  MarkerStore,
  EnqueueOpts,
  EventLogReader,
  QueueOpts,
  WorkerOpts,
} from "./types.js";

interface QueueEntry<S, C> {
  readonly id: string;
  readonly data: { state: S; context: C };
  readonly opts: EnqueueOpts;
  readonly enqueuedAt: number;
}

type FailedHandler = (
  id: string,
  err: unknown,
  attempts: number,
  max: number,
) => Promise<void> | void;

type ExhaustedHandler = (
  id: string,
  err: unknown,
  attempts: number,
) => Promise<void> | void;

/** An in-memory `JobLike` with an observable event log (`createInMemoryJob`). */
export function adaptInMemoryJob<S, C>(
  initial: JobSeed<S, C>,
  opts?: InMemoryJobOptions,
): JobLike<S, unknown, C> & { readonly events: readonly RecordedEvent<unknown>[] } {
  return createInMemoryJob(initial, opts);
}

export interface InMemoryBackend extends QueueBackend {
  /** Test introspection: queueName → ordered entries. */
  readonly _events: ReadonlyMap<string, readonly QueueEntry<unknown, unknown>[]>;
  /** The persisted job (and its events) after `drain()`; prefer `createInMemoryEventLogReader`. */
  getJob(queueName: string, jobId: string): InMemoryJob<unknown, unknown> | undefined;
}

type ErrorHandler = (err: Error) => void;

interface QueueDefaults {
  readonly defaultAttempts: number;
}

/**
 * One `createWorker` call and the handlers registered on its handle, so they
 * leave with it (close, or a replacing `createWorker`). The lists are live: a
 * handler registered mid-drain counts from the next failure on.
 */
interface WorkerRegistration {
  readonly process: (job: JobLike<unknown, unknown, unknown>) => Promise<void>;
  readonly concurrency: number;
  readonly failedHandlers: readonly FailedHandler[];
  readonly exhaustedHandlers: readonly ExhaustedHandler[];
  readonly errorHandlers: readonly ErrorHandler[];
}

const jobKey = (queueName: string, jobId: string): string => `${queueName} ${jobId}`;

// All mutable backend state lives in three tables, reachable only through their operations.

/** Queued entries and per-queue defaults, by queue name. */
const createQueueTable = () => {
  const queues = new Map<string, QueueEntry<unknown, unknown>[]>();
  const queueDefaults = new Map<string, QueueDefaults>();

  const queueOf = (name: string): QueueEntry<unknown, unknown>[] => {
    const existing = queues.get(name);
    if (existing !== undefined) return existing;
    const created: QueueEntry<unknown, unknown>[] = [];
    queues.set(name, created);
    return created;
  };

  return {
    /** Make the queue visible in `_events` before its first enqueue. */
    ensureQueue(name: string): void {
      queueOf(name);
    },
    declareQueue(name: string, defaults: QueueDefaults): void {
      queueOf(name);
      queueDefaults.set(name, defaults);
    },
    defaultsOf(name: string): QueueDefaults {
      return queueDefaults.get(name) ?? { defaultAttempts: 1 };
    },
    /** Append, unless `dedup` and an entry with the same id is already queued. */
    enqueue(name: string, entry: QueueEntry<unknown, unknown>, dedup: boolean): void {
      const q = queueOf(name);
      if (dedup && q.some((e) => e.id === entry.id)) return;
      q.push(entry);
    },
    /** Remove and return the front entry; `undefined` when the queue is empty. */
    takeNext(name: string): QueueEntry<unknown, unknown> | undefined {
      return queueOf(name).shift();
    },
    /** A fresh snapshot, so no caller holds the live table. */
    entries(): ReadonlyMap<string, readonly QueueEntry<unknown, unknown>[]> {
      return new Map(Array.from(queues, ([name, entries]) => [name, [...entries]]));
    },
    clear(): void {
      queues.clear();
      queueDefaults.clear();
    },
  };
};

/** The current worker registration (and so its handlers), by queue name. */
const createRegistrationTable = () => {
  const workers = new Map<string, WorkerRegistration>();
  return {
    register(name: string, registration: WorkerRegistration): void {
      workers.set(name, registration);
    },
    /** Unregister only while `registration` is current: closing a superseded handle is a no-op. */
    unregister(name: string, registration: WorkerRegistration): void {
      if (workers.get(name) === registration) workers.delete(name);
    },
    of(name: string): WorkerRegistration | undefined {
      return workers.get(name);
    },
    clear(): void {
      workers.clear();
    },
  };
};

/** One `InMemoryJob` per (queueName, jobId), kept across retries as the Redis event log is. */
const createJobTable = () => {
  const jobsByKey = new Map<string, InMemoryJob<unknown, unknown>>();
  return {
    /** The job for this entry, created on its first attempt and reused by retries. */
    jobFor(name: string, entry: QueueEntry<unknown, unknown>): InMemoryJob<unknown, unknown> {
      const key = jobKey(name, entry.id);
      const existing = jobsByKey.get(key);
      if (existing !== undefined) return existing;
      // An enqueue is a fresh run at genesis, whatever else the envelope carries.
      const created = createInMemoryJob({ state: entry.data.state, context: entry.data.context });
      jobsByKey.set(key, created);
      return created;
    },
    get(name: string, jobId: string): InMemoryJob<unknown, unknown> | undefined {
      return jobsByKey.get(jobKey(name, jobId));
    },
    clear(): void {
      jobsByKey.clear();
    },
  };
};

type QueueTable = ReturnType<typeof createQueueTable>;
type RegistrationTable = ReturnType<typeof createRegistrationTable>;
type JobTable = ReturnType<typeof createJobTable>;

interface BackendStore {
  readonly queues: QueueTable;
  readonly registrations: RegistrationTable;
  readonly jobs: JobTable;
}

// A handler that itself throws is logged; the drain loop continues.
const notifyErrorHandlers = (handlers: readonly ErrorHandler[], cause: unknown): void => {
  for (const eh of handlers) {
    try {
      eh(cause instanceof Error ? cause : new Error(String(cause)));
    } catch (swallowed) {
      fwLogger().error("[in-memory-queue] onError handler itself threw:", swallowed);
    }
  }
};

// Handlers are read at failure time, so ones registered mid-drain count.
const routeJobFailure = async (
  worker: WorkerRegistration,
  entryId: string,
  jobErr: unknown,
  attempt: number,
  max: number,
): Promise<void> => {
  const isExhausted = attempt >= max;
  const handlers: readonly (FailedHandler | ExhaustedHandler)[] = isExhausted
    ? worker.exhaustedHandlers
    : worker.failedHandlers;
  if (handlers.length === 0) {
    fwLogger().error(
      `[InMemoryQueue] Job "${entryId}" failed (attempt ${attempt}/${max}, exhausted=${isExhausted}) with no handler:`,
      jobErr,
    );
    notifyErrorHandlers(worker.errorHandlers, jobErr);
  }
  for (const handler of handlers) {
    try {
      await (isExhausted
        ? (handler as ExhaustedHandler)(entryId, jobErr, attempt)
        : (handler as FailedHandler)(entryId, jobErr, attempt, max));
    } catch (handlerErr) {
      // A doubly-unhandled failure is logged, never lost.
      if (worker.errorHandlers.length === 0) {
        fwLogger().error(
          `[InMemoryQueue] ${isExhausted ? "onExhausted" : "onFailed"} handler for job "${entryId}" threw (attempt ${attempt}/${max}) with no onError handler:`,
          handlerErr,
        );
      }
      notifyErrorHandlers(worker.errorHandlers, handlerErr);
    }
  }
};

// The attempt budget travels with the job, as in BullMQ.
const runEntry = async (
  jobs: JobTable,
  name: string,
  worker: WorkerRegistration,
  defaults: QueueDefaults,
  entry: QueueEntry<unknown, unknown>,
): Promise<void> => {
  const max = entry.opts.attempts ?? defaults.defaultAttempts;
  const job = jobs.jobFor(name, entry);
  let attempt = 0;
  let succeeded = false;
  while (attempt < max && !succeeded) {
    attempt++;
    try {
      await worker.process(job);
      succeeded = true;
    } catch (jobErr) {
      await routeJobFailure(worker, entry.id, jobErr, attempt, max);
    }
  }
};

const drainQueue = async ({ queues, registrations, jobs }: BackendStore, name: string): Promise<void> => {
  queues.ensureQueue(name);
  const worker = registrations.of(name);
  if (!worker) {
    fwLogger().warn(`[InMemoryQueue] drain() called on queue "${name}" with no registered worker — jobs will not be processed`);
    return;
  }
  const defaults = queues.defaultsOf(name);

  // `concurrency` pullers, as BullMQ's, so concurrency bugs surface in unit
  // tests; one puller runs strictly FIFO.
  const puller = async (): Promise<void> => {
    for (let entry = queues.takeNext(name); entry !== undefined; entry = queues.takeNext(name)) {
      await runEntry(jobs, name, worker, defaults, entry);
    }
  };
  await Promise.all(Array.from({ length: worker.concurrency }, () => puller()));
};

const createQueueOn = <S, C>(store: BackendStore, name: string, opts?: QueueOpts): QueueHandle<S, C> => {
  if (
    opts?.defaultAttempts !== undefined &&
    (!Number.isInteger(opts.defaultAttempts) || opts.defaultAttempts < 1)
  ) {
    throw new RangeError(
      `defaultAttempts must be a finite integer >= 1, got ${opts.defaultAttempts}`,
    );
  }
  store.queues.declareQueue(name, { defaultAttempts: opts?.defaultAttempts ?? 1 });

  return {
    async enqueue(id: string, data: { state: S; context: C }, opts?: EnqueueOpts): Promise<void> {
      // An explicit jobId dedups against a still-queued entry.
      const dedupOnJobId = opts?.jobId !== undefined;
      store.queues.enqueue(
        name,
        {
          id: opts?.jobId ?? id,
          data: data as { state: unknown; context: unknown },
          opts: opts ?? {},
          enqueuedAt: Date.now(),
        },
        dedupOnJobId,
      );
    },

    drain: () => drainQueue(store, name),

    async close(): Promise<void> {},
  };
};

const createWorkerOn = <S, C>(
  registrations: RegistrationTable,
  name: string,
  process: (job: JobLike<S, unknown, C>) => Promise<void>,
  opts?: WorkerOpts,
): WorkerHandle => {
  if (opts?.concurrency !== undefined && (!Number.isInteger(opts.concurrency) || opts.concurrency < 1)) {
    throw new RangeError(`concurrency must be a finite integer >= 1, got ${opts.concurrency}`);
  }
  const failedHandlers: FailedHandler[] = [];
  const exhaustedHandlers: ExhaustedHandler[] = [];
  const errorHandlers: ErrorHandler[] = [];
  const registration: WorkerRegistration = {
    process: process as (job: JobLike<unknown, unknown, unknown>) => Promise<void>,
    concurrency: opts?.concurrency ?? 1,
    failedHandlers,
    exhaustedHandlers,
    errorHandlers,
  };
  registrations.register(name, registration);

  // A handler on a superseded or closed handle could never fire: warn, not store.
  const addHandler = <H>(handlers: H[], kind: "onFailed" | "onExhausted" | "onError", handler: H): void => {
    if (registrations.of(name) !== registration) {
      logFrameworkWithoutThrowing(
        "warn",
        `[InMemoryQueue] ${kind} handler registered on a worker handle for queue "${name}" that is no longer the current registration (superseded or closed) — it will never fire`,
      );
      return;
    }
    handlers.push(handler);
  };

  return {
    onFailed(handler: FailedHandler): void {
      addHandler(failedHandlers, "onFailed", handler);
    },
    onExhausted(handler: ExhaustedHandler): void {
      addHandler(exhaustedHandlers, "onExhausted", handler);
    },
    onError(handler: ErrorHandler): void {
      addHandler(errorHandlers, "onError", handler);
    },
    async close(): Promise<void> {
      registrations.unregister(name, registration);
    },
  };
};

/** An in-memory QueueBackend. */
export function createInMemoryBackend(): InMemoryBackend {
  const store: BackendStore = {
    queues: createQueueTable(),
    registrations: createRegistrationTable(),
    jobs: createJobTable(),
  };

  return {
    createQueue: <S, C>(name: string, opts?: QueueOpts) => createQueueOn<S, C>(store, name, opts),
    createWorker: <S, C>(
      name: string,
      process: (job: JobLike<S, unknown, C>) => Promise<void>,
      opts?: WorkerOpts,
    ) => createWorkerOn<S, C>(store.registrations, name, process, opts),
    // Drops every queue, job and worker registration (handlers included).
    async close(): Promise<void> {
      store.queues.clear();
      store.registrations.clear();
      store.jobs.clear();
    },
    get _events(): ReadonlyMap<string, readonly QueueEntry<unknown, unknown>[]> {
      return store.queues.entries();
    },
    getJob(queueName: string, jobId: string): InMemoryJob<unknown, unknown> | undefined {
      return store.jobs.get(queueName, jobId);
    },
  };
}

/** `EventLogReader` over an in-memory backend; an unknown job reads as empty, as in Redis. */
export function createInMemoryEventLogReader(backend: InMemoryBackend): EventLogReader {
  return {
    async readEvents(queueName, jobId) {
      return backend.getJob(queueName, jobId)?.events ?? [];
    },
    async readEventsBetween(queueName, jobId, fromMs, toMs) {
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
        throw new RangeError(
          `[readEventsBetween] fromMs and toMs must be finite numbers; got fromMs=${fromMs}, toMs=${toMs}`,
        );
      }
      if (toMs < fromMs) {
        throw new RangeError(
          `[readEventsBetween] toMs (${toMs}) must be >= fromMs (${fromMs})`,
        );
      }
      const events = backend.getJob(queueName, jobId)?.events ?? [];
      return events.filter(
        (e: RecordedEvent<unknown>) => e.recordedAtMs >= fromMs && e.recordedAtMs < toMs,
      );
    },
  };
}

/** In-memory MarkerStore; TTL expiry uses `setTimeout`, so fake timers work. */
export interface InMemoryMarkerStoreHandle extends MarkerStore, Disposable {
  /** Cancel all pending TTL timers. Call when discarding the store. */
  close(): void;
}

export function createInMemoryMarkerStore(): InMemoryMarkerStoreHandle {
  const markers = new Map<string, ReturnType<typeof setTimeout>>();

  const close = (): void => {
    for (const handle of markers.values()) clearTimeout(handle);
    markers.clear();
  };

  return {
    async set(key: string, ttlSeconds: number): Promise<void> {
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        throw new RangeError(
          `ttlSeconds must be a finite positive number, got ${ttlSeconds}`,
        );
      }
      const existing = markers.get(key);
      if (existing !== undefined) clearTimeout(existing);

      const handle = setTimeout(() => {
        markers.delete(key);
      }, ttlSeconds * 1000);

      markers.set(key, handle);
    },

    async exists(key: string): Promise<boolean> {
      return markers.has(key);
    },

    async delete(key: string): Promise<void> {
      const handle = markers.get(key);
      if (handle !== undefined) {
        clearTimeout(handle);
        markers.delete(key);
      }
    },

    close,

    [Symbol.dispose](): void {
      close();
    },
  };
}
