// Queue layer interfaces. Must not import bullmq, ioredis or queue-bullmq/** (check-imports.ts).

import type { JobLike, RecordedEvent } from "../state-machine/types.js";

// FR-041: Options types

export interface EnqueueOpts {
  /** Job priority (lower = higher priority) */
  readonly priority?: number;
  /** Delay in milliseconds before the job becomes active */
  readonly delayMs?: number;
  /** Queue-level max attempts (outer crash-fallback loop, AD-5) */
  readonly attempts?: number;
  /** Unique dedup key — if set, duplicate enqueues are silently ignored */
  readonly jobId?: string;
}

/**
 * How many finished jobs a backend keeps: `true` removes at once, `false` keeps
 * all (an explicit opt-out), a number keeps that many, and an object bounds by
 * age in seconds and/or count.
 */
export type JobRetention =
  | boolean
  | number
  | { readonly age: number; readonly count?: number }
  | { readonly count: number; readonly age?: number };

export interface QueueOpts {
  /** Default max attempts per job, overridable per enqueue; omitted ⇒ 1 (no retry). */
  readonly defaultAttempts?: number;
  /** Completed-job retention for BullMQ; omitted ⇒ its bounded default (#230). */
  readonly removeOnComplete?: JobRetention;
  /** Failed-job retention for BullMQ; omitted ⇒ its bounded default (#230). */
  readonly removeOnFail?: JobRetention;
}

export interface WorkerOpts {
  /** Max concurrent jobs processed by this worker */
  readonly concurrency?: number;
}

/** Read side of the per-job event log; the write side is `JobLike.appendEvent`. */
export interface EventLogReader {
  /** All events for a job in insertion order. */
  readEvents(queueName: string, jobId: string): Promise<readonly RecordedEvent<unknown>[]>;

  /** Events recorded in `[fromMs, toMs)`, filtered server-side where the backend can. */
  readEventsBetween(
    queueName: string,
    jobId: string,
    fromMs: number,
    toMs: number,
  ): Promise<readonly RecordedEvent<unknown>[]>;
}

/** Options for the per-job event log (AD-3, FR-048) */
export interface EventLogOpts {
  /** Maximum number of events to retain per stream (default 10000) */
  readonly maxLen?: number;
  /** Use approximate XADD MAXLEN ~ trimming (default true) */
  readonly approximate?: boolean;
  /** Override the Redis Stream key for a given queue + job (default: `events:${queueName}:${jobId}`) */
  readonly streamKey?: (queueName: string, jobId: string) => string;
  /** Clock for `recordedAtMs`; defaults to `Date.now`. */
  readonly now?: () => number;
}

// FR-040: Factory abstraction

/** Backend-agnostic queue factory — FR-040. Workers see the enqueued envelope as `job.data`. */
export interface QueueBackend {
  createQueue<S, C>(name: string, opts?: QueueOpts): QueueHandle<S, C>;
  createWorker<S, C>(
    name: string,
    process: (job: JobLike<S, unknown, C>) => Promise<void>,
    opts?: WorkerOpts,
  ): WorkerHandle;
  /** Close every queue/worker and the shared Redis client (BullMQ). Idempotent. */
  close(): Promise<void>;
}

// FR-041: Runtime handles

/** Enqueue API exposed to producers — FR-041. */
export interface QueueHandle<S, C> {
  enqueue(id: string, data: { state: S; context: C }, opts?: EnqueueOpts): Promise<void>;
  drain(): Promise<void>;
  close(): Promise<void>;
}

/** Worker lifecycle handle — FR-041, FR-042. */
export interface WorkerHandle {
  /** Called on mid-retry failures only (attempts < max); exhaustion fires `onExhausted`. */
  onFailed(
    handler: (
      id: string,
      err: unknown,
      attempts: number,
      max: number,
    ) => Promise<void> | void,
  ): void;
  /** Called exactly once when a job exhausts its retry budget. */
  onExhausted(
    handler: (
      id: string,
      err: unknown,
      attempts: number,
    ) => Promise<void> | void,
  ): void;
  /** Called on unhandled worker-level errors. */
  onError(handler: (err: Error) => void): void;
  /**
   * Stop taking jobs. BullMQ: running jobs finish first while Redis is there; without
   * Redis they are left to run again, and a close that cannot finish rejects. In memory:
   * running jobs are not waited for. Every call after the first shares its outcome.
   */
  close(): Promise<void>;
}

// FR-043: Idempotency marker store

/** TTL-bounded keyed markers for idempotency and scheduler dependencies — FR-043. */
export interface MarkerStore {
  /** Persist a marker with a TTL. Re-setting an existing key resets its TTL. */
  set(key: string, ttlSeconds: number): Promise<void>;
  /** Returns true if the key exists and has not expired */
  exists(key: string): Promise<boolean>;
  /** Remove a marker immediately */
  delete(key: string): Promise<void>;
}

/** Notification sink for a job that exhausted its queue-level retries — FR-044. */
export interface DeadLetterNotifier {
  notify(recipients: readonly string[], message: string): Promise<void>;
}

/** Options for `attachDeadLetterHandler`; both callbacks run only for an exhausted job. */
export interface DeadLetterOpts {
  /**
   * Recipients for the exhausted job, from its id and raw error: `WorkerHandle.onFailed`
   * exposes no job data, so routing needs no separate `getData` lookup.
   */
  readonly getRecipients: (id: string, err: unknown) => readonly string[];
  /** Format the message from the job id and the raw (unstringified) error. */
  readonly formatMessage: (id: string, err: unknown) => string;
}
