/**
 * A `QueueBackend` a tenant's worker can run under its per-tenant Redis ACL
 * (ADR-0145). BullMQ cannot: it runs Lua scripts, asks Redis for its INFO and writes
 * `bull:*` keys, all of which `buildAclSpec` denies, so a worker on BullMQ had to
 * open Redis with the supervisor's admin credential (#229).
 *
 * The HITL run queue uses its backend only as a wakeup trigger: the run store
 * owns the run, a Redis lease keeps one slice per run, and reconciliation wakes
 * every unfinished run again. So this queue is a list and a sorted set under
 * `fugue:<tenant>:` (`wakeupQueueKeys`), driven with plain list, sorted-set and
 * WATCH/MULTI/EXEC commands. It keeps no finished wakeup, no checkpoint and no
 * event log: its job's writes refuse. A wakeup taken by a worker that then dies
 * is lost, and reconciliation wakes its run.
 */

import type { Redis as IoRedis } from "ioredis";
import { GENESIS_TRANSITIONS, safeErrorMessage } from "@fuguejs/framework";
import type { EnqueueOpts, JobLike, QueueBackend, QueueHandle, QueueOpts, WorkerHandle, WorkerOpts } from "@fuguejs/framework";
import {
  attachRedisErrorListener,
  bindRedisAclCredential,
  defaultIoredisFactory,
  ensureConnected,
  quitOrDrop,
  REDIS_COMMAND_OPTIONS,
  type RedisAclCredential,
  type RedisClientFactory,
} from "../../adapters/redis-connectivity.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import type { TenantId } from "../../domain/tenant.js";
import type { LogPort } from "../../ports.js";
import {
  encodeWakeupEnvelope,
  nextAttemptOf,
  parseWakeupEnvelope,
  retryBackoffMs,
  wakeupQueueKeys,
  type WakeupEnvelope,
  type WakeupQueueKeys,
} from "./redis-wakeup-envelope.js";

/** The clocks and pauses of the queue; tests shorten them. */
export interface WakeupTiming {
  /** How long one BRPOP waits for a wakeup, in seconds: how soon a closing worker notices. */
  readonly pollSec: number;
  /** How often delayed wakeups that are due are moved to the ready list. */
  readonly promoteEveryMs: number;
  readonly backoffMs: (failedAttempt: number) => number;
  /** The pause after a failed BRPOP, so a Redis outage is not a busy loop. */
  readonly errorPauseMs: number;
  readonly now: () => number;
}

const DEFAULT_TIMING: WakeupTiming = { pollSec: 1, promoteEveryMs: 150, backoffMs: retryBackoffMs, errorPauseMs: 250, now: Date.now };

export interface RedisWakeupBackendDeps {
  readonly redisUrl: string;
  /** The worker's scoped ACL credential; absent, the credential `redisUrl` carries. */
  readonly aclCredential: RedisAclCredential | undefined;
  readonly tenant: TenantId;
  readonly logger?: LogPort | undefined;
  readonly createClient?: RedisClientFactory;
  readonly timing?: Partial<WakeupTiming>;
}

interface WakeupContext {
  /** Enqueues, retries and the promoter's transactions; a worker's BRPOP has a connection of its own. */
  readonly producer: IoRedis;
  readonly openClient: (role: string) => IoRedis;
  readonly tenant: TenantId;
  readonly timing: WakeupTiming;
  readonly logger: LogPort | undefined;
}

type FailedHandler = (id: string, err: unknown, attempts: number, max: number) => Promise<void> | void;
type ExhaustedHandler = (id: string, err: unknown, attempts: number) => Promise<void> | void;
type ErrorHandler = (err: Error) => void;

interface WorkerHandlers {
  readonly failed: FailedHandler[];
  readonly exhausted: ExhaustedHandler[];
  readonly errors: ErrorHandler[];
}

const PROMOTE_BATCH = 100;
const PROMOTE_ROUNDS = 4;

const closeOnce = (close: () => Promise<void>): (() => Promise<void>) => {
  let closing: Promise<void> | undefined;
  return () => (closing ??= close());
};

const assertPositiveInteger = (field: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    throw new RangeError(`${field} must be a finite integer >= 1, got ${value}`);
  }
};

/** Fail closed on what a trigger queue does not do, rather than ignore it. */
const assertSupported = (opts: EnqueueOpts | undefined): void => {
  if (opts?.jobId !== undefined || opts?.priority !== undefined) {
    throw new RangeError("the tenant wakeup queue has no job-id deduplication and no priorities");
  }
  assertPositiveInteger("attempts", opts?.attempts);
};

/** Ready now, or due at `now + delayMs`. Identical delayed wakeups are one: a wakeup is idempotent. */
const storeWakeup = async (ctx: WakeupContext, keys: WakeupQueueKeys, envelope: WakeupEnvelope, delayMs: number): Promise<void> => {
  await ensureConnected(ctx.producer);
  const encoded = encodeWakeupEnvelope(envelope);
  if (delayMs > 0) await ctx.producer.zadd(keys.delayed, ctx.timing.now() + delayMs, encoded);
  else await ctx.producer.lpush(keys.ready, encoded);
};

const createQueueOn = <S, C>(ctx: WakeupContext, name: string, opts?: QueueOpts): QueueHandle<S, C> => {
  assertPositiveInteger("defaultAttempts", opts?.defaultAttempts);
  const keys = wakeupQueueKeys(ctx.tenant, name);
  const defaultAttempts = opts?.defaultAttempts ?? 1;
  return {
    enqueue: async (id, data, enqueueOpts) => {
      assertSupported(enqueueOpts);
      const envelope = { jobId: id, data: { state: data.state, context: data.context }, attempt: 1, maxAttempts: enqueueOpts?.attempts ?? defaultAttempts };
      try {
        await storeWakeup(ctx, keys, envelope, enqueueOpts?.delayMs ?? 0);
      } catch (error) {
        throw new Error(`enqueue failed for wakeup queue "${name}" job "${id}": ${safeErrorMessage(error)}`, { cause: error });
      }
    },
    drain: async () => {
      await ensureConnected(ctx.producer);
      await ctx.producer.del(keys.ready, keys.delayed);
    },
    close: async () => {},
  };
};

/**
 * Move due delayed wakeups to the ready list, atomically under a WATCH on the
 * sorted set. A round whose EXEC is aborted by a concurrent write is repeated,
 * a few times; what is left waits for the next tick.
 */
const promoteDue = async (ctx: WakeupContext, keys: WakeupQueueKeys): Promise<void> => {
  const client = ctx.producer;
  await ensureConnected(client);
  for (let round = 0; round < PROMOTE_ROUNDS; round++) {
    await client.watch(keys.delayed);
    const due = await client.zrangebyscore(keys.delayed, "-inf", ctx.timing.now(), "LIMIT", 0, PROMOTE_BATCH);
    if (due.length === 0) {
      await client.unwatch();
      return;
    }
    const executed = await client.multi().zrem(keys.delayed, ...due).lpush(keys.ready, ...due).exec();
    if (executed === null) continue;
    const failed = executed.find(([commandError]) => commandError !== null);
    if (failed !== undefined) throw failed[0];
    return;
  }
};

/** A failed round leaves WATCH state on the producer's connection; it is cleared before the next command. */
const promoteReporting = async (ctx: WakeupContext, keys: WakeupQueueKeys): Promise<void> => {
  try {
    await promoteDue(ctx, keys);
  } catch (error) {
    await ctx.producer.unwatch().catch((cleanupError: unknown) => {
      // A connection whose WATCH cannot be cleared is replaced, so no later command runs watched.
      logWithoutThrowing(ctx.logger, "warn", "hitl: UNWATCH failed; reconnecting the wakeup producer", { error: safeErrorMessage(cleanupError) });
      ctx.producer.disconnect(true);
    });
    logWithoutThrowing(ctx.logger, "warn", "hitl: delayed wakeups could not be promoted; the next tick tries again", { error: safeErrorMessage(error) });
  }
};

/** Ticks never overlap. Returns the stop, which waits for a running tick. */
const startPromoter = (ctx: WakeupContext, keys: WakeupQueueKeys): (() => Promise<void>) => {
  let running: Promise<void> | undefined;
  const tick = (): void => {
    running ??= promoteReporting(ctx, keys).finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, ctx.timing.promoteEveryMs);
  timer.unref?.();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
};

const reportWorkerError = (ctx: WakeupContext, handlers: WorkerHandlers, error: unknown): void => {
  const asError = error instanceof Error ? error : new Error(safeErrorMessage(error));
  if (handlers.errors.length === 0) logWithoutThrowing(ctx.logger, "error", "hitl: wakeup worker error", { error: safeErrorMessage(error) });
  for (const handler of handlers.errors) {
    try {
      handler(asError);
    } catch (handlerError) {
      logWithoutThrowing(ctx.logger, "error", "hitl: a wakeup worker onError handler threw", { error: safeErrorMessage(handlerError) });
    }
  }
};

const dispatchEach = async <H>(ctx: WakeupContext, handlers: WorkerHandlers, list: readonly H[], call: (handler: H) => Promise<void> | void): Promise<void> => {
  for (const handler of list) {
    try {
      await call(handler);
    } catch (error) {
      reportWorkerError(ctx, handlers, error);
    }
  }
};

/** The last attempt goes to `onExhausted`; an earlier one is stored again, delayed, and goes to `onFailed`. */
const settleFailure = async (ctx: WakeupContext, keys: WakeupQueueKeys, handlers: WorkerHandlers, envelope: WakeupEnvelope, error: unknown): Promise<void> => {
  const { jobId, attempt, maxAttempts } = envelope;
  if (attempt >= maxAttempts) {
    await dispatchEach(ctx, handlers, handlers.exhausted, (handler) => handler(jobId, error, attempt));
    return;
  }
  try {
    await storeWakeup(ctx, keys, nextAttemptOf(envelope), ctx.timing.backoffMs(attempt));
  } catch (storeError) {
    reportWorkerError(ctx, handlers, new Error(`the retry of wakeup "${jobId}" could not be stored; reconciliation wakes its run: ${safeErrorMessage(storeError)}`));
  }
  await dispatchEach(ctx, handlers, handlers.failed, (handler) => handler(jobId, error, attempt, maxAttempts));
};

const refuseWrite = (what: string) => async (): Promise<never> => {
  throw new Error(`the tenant wakeup queue keeps no ${what}: a wakeup is only a trigger`);
};

/** The queue is generic over what its producer enqueued: the consumer parses the data again (`parseRunTrigger`). */
const wakeupJob = <S, C>(envelope: WakeupEnvelope): JobLike<S, unknown, C> => ({
  data: { state: envelope.data.state as S, context: envelope.data.context as C, transitions: GENESIS_TRANSITIONS },
  updateData: refuseWrite("checkpoint"),
  updateProgress: refuseWrite("progress"),
  appendEvent: refuseWrite("event log"),
});

type Process<S, C> = (job: JobLike<S, unknown, C>) => Promise<void>;

/** Never rejects: every outcome is settled or reported here. */
const runWakeup = async <S, C>(ctx: WakeupContext, keys: WakeupQueueKeys, handlers: WorkerHandlers, process: Process<S, C>, raw: string): Promise<void> => {
  const parsed = parseWakeupEnvelope(raw);
  if (!parsed.ok) {
    reportWorkerError(ctx, handlers, new Error(`dropped a wakeup: ${parsed.error}`));
    return;
  }
  try {
    await process(wakeupJob<S, C>(parsed.value));
  } catch (error) {
    await settleFailure(ctx, keys, handlers, parsed.value, error);
  }
};

interface ConsumerState {
  stopping: boolean;
  /** Whether the last BRPOP failed: an outage is reported once, not on every retry. */
  failing: boolean;
  readonly inFlight: Set<Promise<void>>;
}

/** The next wakeup, or undefined when none came in time or Redis could not be asked. */
const takeNext = async (ctx: WakeupContext, keys: WakeupQueueKeys, consumer: IoRedis, state: ConsumerState, handlers: WorkerHandlers): Promise<string | undefined> => {
  try {
    await ensureConnected(consumer);
    const popped = await consumer.brpop(keys.ready, ctx.timing.pollSec);
    state.failing = false;
    return popped === null ? undefined : popped[1];
  } catch (error) {
    if (state.stopping) return undefined;
    if (!state.failing) reportWorkerError(ctx, handlers, new Error(`the wakeup queue cannot be read: ${safeErrorMessage(error)}`));
    state.failing = true;
    await new Promise((resolve) => setTimeout(resolve, ctx.timing.errorPauseMs));
    return undefined;
  }
};

/** A wakeup taken as the worker stops goes back where the next worker takes first. */
const giveBack = async (ctx: WakeupContext, keys: WakeupQueueKeys, handlers: WorkerHandlers, raw: string): Promise<void> => {
  try {
    await ctx.producer.rpush(keys.ready, raw);
  } catch (error) {
    reportWorkerError(ctx, handlers, new Error(`a wakeup taken while stopping could not be put back; reconciliation wakes its run: ${safeErrorMessage(error)}`));
  }
};

const consume = async <S, C>(ctx: WakeupContext, keys: WakeupQueueKeys, consumer: IoRedis, state: ConsumerState, handlers: WorkerHandlers, process: Process<S, C>, concurrency: number): Promise<void> => {
  while (!state.stopping) {
    if (state.inFlight.size >= concurrency) {
      await Promise.race(state.inFlight);
      continue;
    }
    const raw = await takeNext(ctx, keys, consumer, state, handlers);
    if (raw === undefined) continue;
    if (state.stopping) return giveBack(ctx, keys, handlers, raw);
    const running = runWakeup(ctx, keys, handlers, process, raw).finally(() => state.inFlight.delete(running));
    state.inFlight.add(running);
  }
};

/**
 * Stop taking wakeups and let the running ones finish (ADR-0134): the producer
 * stays open meanwhile, so a slice that hands its run over can still enqueue.
 */
const createWorkerOn = <S, C>(ctx: WakeupContext, name: string, process: Process<S, C>, opts?: WorkerOpts): { readonly handle: WorkerHandle; readonly close: () => Promise<void> } => {
  assertPositiveInteger("concurrency", opts?.concurrency);
  const keys = wakeupQueueKeys(ctx.tenant, name);
  const consumer = ctx.openClient(`wakeup-consumer:${name}`);
  const handlers: WorkerHandlers = { failed: [], exhausted: [], errors: [] };
  const state: ConsumerState = { stopping: false, failing: false, inFlight: new Set() };
  const stopPromoter = startPromoter(ctx, keys);
  const loop = consume(ctx, keys, consumer, state, handlers, process, opts?.concurrency ?? 1);
  const close = closeOnce(async () => {
    state.stopping = true;
    await stopPromoter();
    await loop;
    await Promise.allSettled([...state.inFlight]);
    await quitOrDrop(consumer);
  });
  const handle: WorkerHandle = {
    onFailed: (handler) => { handlers.failed.push(handler); },
    onExhausted: (handler) => { handlers.exhausted.push(handler); },
    onError: (handler) => { handlers.errors.push(handler); },
    close,
  };
  return { handle, close };
};

const closeBackend = async (ctx: WakeupContext, workerClosers: ReadonlySet<() => Promise<void>>): Promise<void> => {
  const results = await Promise.allSettled([...workerClosers].map((close) => close()));
  const quit = await Promise.allSettled([quitOrDrop(ctx.producer)]);
  const failures = [...results, ...quit].flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
  if (failures.length > 0) throw new AggregateError(failures, `the tenant wakeup queue closed with ${failures.length} failure(s)`);
};

/** Connections are opened lazily and dialled on first use, as the rest of the worker's are. */
export const createRedisWakeupBackend = async (deps: RedisWakeupBackendDeps): Promise<QueueBackend> => {
  const makeClient = deps.createClient ?? (await defaultIoredisFactory());
  const clientUrl = deps.aclCredential === undefined ? deps.redisUrl : bindRedisAclCredential(deps.redisUrl, deps.aclCredential);
  const openClient = (role: string): IoRedis => {
    // The scoped ACL denies INFO, ioredis's readiness probe.
    const client = makeClient(clientUrl, { ...REDIS_COMMAND_OPTIONS, ...(deps.aclCredential === undefined ? {} : { enableReadyCheck: false }) });
    attachRedisErrorListener(client, deps.logger, { role });
    return client;
  };
  const ctx: WakeupContext = { producer: openClient("wakeup-producer"), openClient, tenant: deps.tenant, timing: { ...DEFAULT_TIMING, ...deps.timing }, logger: deps.logger };
  const workerClosers = new Set<() => Promise<void>>();
  return {
    createQueue: <S, C>(name: string, opts?: QueueOpts) => createQueueOn<S, C>(ctx, name, opts),
    createWorker: <S, C>(name: string, process: Process<S, C>, opts?: WorkerOpts) => {
      const { handle, close } = createWorkerOn(ctx, name, process, opts);
      workerClosers.add(close);
      return handle;
    },
    close: closeOnce(() => closeBackend(ctx, workerClosers)),
  };
};
