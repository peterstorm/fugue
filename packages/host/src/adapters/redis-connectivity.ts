/**
 * The ioredis-backed `RedisPort`, shared by `main.ts`, `worker-main.ts` (plus an
 * optional per-tenant ACL credential, ADR-0067) and `main-supervisor.ts`.
 */

import type {
  HitlRedisPort,
  LogPort,
  RedisConnectivityPort,
  RedisGuardedWrite,
  RedisPort,
  RedisSpendAppend,
  RedisValueGuard,
} from "../ports.js";
import type { HostError } from "../domain/host-error.js";
import type { RedisTarget } from "../domain/redis-credential-posture.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
// Type-only: the driver loads via the dynamic import in `defaultIoredisFactory`.
import type { Redis as IoRedis, RedisOptions } from "ioredis";
import {
  addSpendRecordInteger,
  parseSpendRecordInteger,
  recordOf,
  SPEND_HASH_FIELDS,
  SPEND_MARKER_VALUE,
  SPEND_USAGE_UNKNOWN_FIELD,
  unpricedModelHashField,
} from "../domain/spend-record.js";

/** Structural so the worker's `AclCredential` satisfies it without a dependency on the worker bootstrap. */
export interface RedisAclCredential {
  readonly username: string;
  readonly password: string;
}

export interface RedisConnectivityBundle {
  readonly port: RedisConnectivityPort;
  readonly redis: RedisPort;
  readonly disconnect: () => Promise<void>;
}

/** A thrown ioredis error as `redis-unavailable`, naming the verb + key, never a value. */
const redisErr = (operation: string, e: unknown): HostError => ({
  kind: "redis-unavailable",
  operation: `${operation}: ${safeErrorMessage(e)}`,
});

type RedisFailure = (operation: string, error: unknown) => HostError;
type RedisExecResults = ReadonlyArray<readonly [Error | null, unknown]> | null;

/** Prove one MULTI result list is complete and free of queued command errors. */
const requireTransactionResults = (
  operation: string,
  executed: RedisExecResults,
  expectedCommands: number,
): Exclude<RedisExecResults, null> => {
  if (executed === null) {
    throw new Error(`${operation} EXEC unexpectedly aborted without WATCH`);
  }
  if (executed.length !== expectedCommands) {
    throw new Error(
      `${operation} EXEC returned ${executed.length} results for ` +
        `${expectedCommands} queued commands`,
    );
  }
  for (const [commandError] of executed) {
    if (commandError !== null) throw commandError;
  }
  return executed;
};

type IoredisMulti = ReturnType<IoRedis["multi"]>;

/** Run one Redis command, answering a thrown failure as the port's Err. */
type RedisCall = <T>(
  describe: () => string,
  run: () => Promise<T>,
) => Promise<Result<T, HostError>>;

/**
 * WATCH rounds per optimistic transaction. A null EXEC means nothing committed,
 * so a round is safe to repeat, but a hot key must not hold the connection's
 * transaction queue forever.
 */
export const WATCHED_EXEC_ROUNDS = 16;

export const WATCH_ROUNDS_EXHAUSTED = `a watched key changed before EXEC on each of ${WATCHED_EXEC_ROUNDS} rounds`;

/** A null EXEC (`exec-aborted`) has already cleared the WATCH; nothing is left to UNWATCH. */
type WatchRound<T> = { readonly kind: "settled"; readonly result: Result<T, HostError> } | { readonly kind: "exec-aborted" };

const settled = <T,>(result: Result<T, HostError>): WatchRound<T> => ({ kind: "settled", result });
const EXEC_ABORTED: WatchRound<never> = Object.freeze({ kind: "exec-aborted" });

/** Runs a transaction behind the connection's serialized gate, repeating aborted rounds up to WATCHED_EXEC_ROUNDS. */
type WatchGuarded = <T>(
  operation: string,
  round: () => Promise<WatchRound<T>>,
) => Promise<Result<T, HostError>>;

interface IoredisConnection {
  readonly client: IoRedis;
  readonly redisCall: RedisCall;
  readonly watchGuarded: WatchGuarded;
}

export const redisCallOf = (client: ConnectableRedis, redisFailure: RedisFailure): RedisCall =>
  async (describe, run) => {
    try {
      await ensureConnected(client);
      return ok(await run());
    } catch (error) {
      return err(redisFailure(describe(), error));
    }
  };

/** Queue every transaction on one connection behind the one before it. */
const createTransactionQueue = () => {
  let transactionTail: Promise<void> = Promise.resolve();
  return async <T,>(
    work: () => Promise<Result<T, HostError>>,
  ): Promise<Result<T, HostError>> => {
    let releaseTurn: () => void = () => {};
    const turn = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const previous = transactionTail;
    transactionTail = previous.then(() => turn);
    await previous;
    try {
      return await work();
    } finally {
      releaseTurn();
    }
  };
};

/**
 * WATCH state is per-connection, so a failed UNWATCH replaces the connection:
 * the new one watches nothing, and later guarded calls work again.
 */
const createWatchGate = (client: IoRedis, redisFailure: RedisFailure): WatchGuarded => {
  const serializeTransaction = createTransactionQueue();
  return (operation, round) =>
    serializeTransaction(async () => {
      try {
        await ensureConnected(client);
        for (let attempt = 0; attempt < WATCHED_EXEC_ROUNDS; attempt++) {
          const outcome = await round();
          if (outcome.kind === "settled") return outcome.result;
        }
        return err(redisFailure(operation, new Error(WATCH_ROUNDS_EXHAUSTED)));
      } catch (error) {
        try {
          await client.unwatch();
        } catch (cleanupError) {
          // Not ready: the watching connection is already gone, and a redial must not be cut short.
          if (client.status === "ready") client.disconnect(true);
          return err(redisFailure(
            `${operation}; primary failure: ${safeErrorMessage(error)}; UNWATCH cleanup failure`,
            cleanupError,
          ));
        }
        return err(redisFailure(operation, error));
      }
    });
};

const stageGuardedSet = (
  multi: IoredisMulti,
  key: string,
  value: string,
  opts: RedisGuardedWrite["opts"],
): IoredisMulti => {
  if ("persist" in opts) return multi.set(key, value);
  return opts.expiresInMs !== undefined
    ? multi.set(key, value, "PX", opts.expiresInMs)
    : multi.set(key, value, "EX", opts.expiresInSec);
};

/**
 * One round: WATCH the guards, settle `false` unless each holds its expected
 * value, then stage every SET in one MULTI; a null EXEC repeats the round. Both
 * lists are non-empty: WATCH of no key is a Redis error, and an EXEC of no write
 * would report a commit that wrote nothing.
 */
const setIfGuardsHold = (
  client: IoRedis,
  guards: readonly [RedisValueGuard, ...RedisValueGuard[]],
  writes: readonly [RedisGuardedWrite, ...RedisGuardedWrite[]],
) => async (): Promise<WatchRound<boolean>> => {
  await client.watch(...guards.map((guard) => guard.key));
  const actual = await Promise.all(guards.map((guard) => client.get(guard.key)));
  if (actual.some((observed, index) => observed !== guards[index]!.expectedValue)) {
    await client.unwatch();
    return settled(ok(false));
  }
  const staged = writes.reduce((multi, { key, value, opts }) => stageGuardedSet(multi, key, value, opts), client.multi());
  const executed = await staged.exec();
  if (executed === null) return EXEC_ABORTED;
  for (const [commandError] of executed) {
    if (commandError !== null) throw commandError;
  }
  return settled(ok(executed.every(([, written]) => written === "OK")));
};

const compareAndRun = (
  { client, watchGuarded }: IoredisConnection,
  operation: string,
  key: string,
  expectedValue: string,
  stage: (multi: IoredisMulti) => IoredisMulti,
): Promise<Result<boolean, HostError>> =>
  watchGuarded(`${operation} ${key}`, async () => {
    await client.watch(key);
    if (await client.get(key) !== expectedValue) {
      await client.unwatch();
      return settled(ok(false));
    }
    const executed = await stage(client.multi()).exec();
    // A changed key fails the compare: a null EXEC settles false, never a retry.
    if (executed === null) return settled(ok(false));
    const [commandError, applied] = executed[0] ?? [];
    if (commandError !== null) throw commandError;
    return settled(ok(applied === 1));
  });

type SetNxIfPresentOutcome = "not-present" | "created" | "exists";

/** One round of SET `key` NX under a WATCH on `guardKey`, only while the guard key exists, holding one of `guardIn` when given. */
const setNxIfPresentOn = (
  client: IoRedis,
  guardKey: string,
  key: string,
  value: string,
  { expiresInSec, guardIn }: { readonly expiresInSec: number; readonly guardIn?: readonly string[] | undefined },
) => async (): Promise<WatchRound<SetNxIfPresentOutcome>> => {
  await client.watch(guardKey);
  const guard = await client.get(guardKey);
  if (guard === null || guardIn?.includes(guard) === false) {
    await client.unwatch();
    return settled(ok("not-present"));
  }
  const executed = await client.multi().set(key, value, "EX", expiresInSec, "NX").exec();
  if (executed === null) return EXEC_ABORTED;
  const [commandError, created] = executed[0] ?? [];
  if (commandError !== null) throw commandError;
  return settled(ok(created === "OK" ? "created" : "exists"));
};

const keyValueCommandsOf = (
  { client, redisCall }: IoredisConnection,
): Pick<RedisPort, "get" | "set" | "del" | "scan" | "setNx"> => ({
  get: (key) => redisCall(() => `GET ${key}`, () => client.get(key)),
  set: (key, value, opts) =>
    redisCall(() => `SET ${key}`, () =>
      opts?.expiresInSec !== undefined
        ? client.set(key, value, "EX", opts.expiresInSec)
        : client.set(key, value)),
  del: (key, ...additionalKeys) => {
    const keys = [key, ...additionalKeys];
    return redisCall(() => `DEL ${keys.join(" ")}`, () => client.del(...keys));
  },
  scan: (pattern, cursor = "0") =>
    redisCall(() => `SCAN ${pattern}`, async () => {
      const [nextCursor, keys] = await client.scan(cursor, "MATCH", pattern, "COUNT", 100);
      return { cursor: nextCursor, keys };
    }),
  setNx: (key, value, opts) =>
    redisCall(() => `SETNX ${key}`, async () =>
      opts?.expiresInSec !== undefined
        ? (await client.set(key, value, "EX", opts.expiresInSec, "NX")) === "OK"
        : (await client.setnx(key, value)) === 1),
});

const hashAndSetCommandsOf = (
  { client, redisCall }: IoredisConnection,
): Pick<RedisPort, "hGetAll" | "hSet" | "sAdd" | "sRem" | "sMembers"> => ({
  hGetAll: (key) => redisCall(() => `HGETALL ${key}`, () => client.hgetall(key)),
  // With a TTL, field write and EXPIRE are one transaction: a crash between
  // them would leave the key immortal.
  hSet: (key, field, value, opts) =>
    opts?.expiresInSec === undefined
      ? redisCall(() => `HSET ${key} ${field}`, async () => {
          await client.hset(key, field, value);
        })
      : redisCall(() => `MULTI HSET+EXPIRE ${key} ${field}`, async () => {
          const executed = await client
            .multi()
            .hset(key, field, value)
            .expire(key, opts.expiresInSec!)
            .exec();
          requireTransactionResults(`MULTI HSET+EXPIRE ${key}`, executed, 2);
        }),
  sAdd: (key, member) => redisCall(() => `SADD ${key}`, () => client.sadd(key, member)),
  sRem: (key, member) => redisCall(() => `SREM ${key}`, () => client.srem(key, member)),
  sMembers: (key) => redisCall(() => `SMEMBERS ${key}`, () => client.smembers(key)),
});

const guardedWriteCommandsOf = (
  connection: IoredisConnection,
): Required<Pick<
  RedisPort,
  "compareAndDelete" | "compareAndExpire" | "setIfValue" | "setAllIfValues" | "setNxIfPresent"
>> => {
  const { client, watchGuarded } = connection;
  return {
    compareAndDelete: (key, expectedValue) =>
      compareAndRun(connection, "COMPARE-AND-DELETE", key, expectedValue, (multi) => multi.del(key)),
    compareAndExpire: (key, expectedValue, expiresInSec) =>
      compareAndRun(connection, "COMPARE-AND-EXPIRE", key, expectedValue, (multi) => multi.expire(key, expiresInSec)),
    setIfValue: (guardKey, expectedValue, key, value, opts) =>
      watchGuarded(
        `SET-IF-VALUE ${guardKey} -> ${key}`,
        setIfGuardsHold(client, [{ key: guardKey, expectedValue }], [{ key, value, opts }]),
      ),
    setAllIfValues: (guards, writes) =>
      watchGuarded(
        `SET-ALL-IF-VALUES ${guards.map((guard) => guard.key).join(",")} -> ${writes.map((write) => write.key).join(",")}`,
        setIfGuardsHold(client, guards, writes),
      ),
    setNxIfPresent: (guardKey, key, value, opts) =>
      watchGuarded(`SETNX-IF-PRESENT ${guardKey} -> ${key}`, setNxIfPresentOn(client, guardKey, key, value, opts)),
  };
};

type SpendNumericEntry = readonly [field: string, delta: number];
type SpendTotal = readonly [field: string, delta: number, total: number];

interface SpendAppendPlan {
  readonly numericEntries: readonly SpendNumericEntry[];
  readonly markerFields: readonly string[];
}

/** Runs before WATCH so hostile model text cannot leave WATCH state on the shared connection. */
const planSpendAppend = (append: RedisSpendAppend): SpendAppendPlan => {
  const record = recordOf(append.delta);
  const numericEntries: readonly SpendNumericEntry[] = [
    [SPEND_HASH_FIELDS.micros, record.micros],
    [SPEND_HASH_FIELDS.tokens, record.tokens],
    [SPEND_HASH_FIELDS.calls, record.calls],
  ];
  if (numericEntries.some(([, value]) => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error("Redis spend append rejected a non-negative-safe-integer invariant violation");
  }
  const markerFields = [
    ...(record.usageUnknown ? [SPEND_USAGE_UNKNOWN_FIELD] : []),
    ...record.unpricedModels.map(unpricedModelHashField),
  ];
  return { numericEntries, markerFields };
};

/** Read the watched hash's current totals and add each delta, saturating. */
const readSpendTotals = async (
  client: IoRedis,
  key: string,
  numericEntries: readonly SpendNumericEntry[],
): Promise<readonly SpendTotal[]> => {
  const stored = await Promise.all(
    numericEntries.map(async ([field, delta]) => ({ field, delta, raw: await client.hget(key, field) })),
  );
  return stored.map(({ field, delta, raw }) => {
    const current = raw === null ? 0 : parseSpendRecordInteger(raw);
    if (current === undefined) {
      throw new Error(`Redis spend append found malformed ${field} value '${raw}'`);
    }
    return [field, delta, delta === 0 ? current : addSpendRecordInteger(current, delta)] as const;
  });
};

/** Counts queued commands so the EXEC reply can be proved complete. */
const stageSpendAppend = (
  client: IoRedis,
  append: RedisSpendAppend,
  markerFields: readonly string[],
  totals: readonly SpendTotal[],
): { readonly transaction: IoredisMulti; readonly queuedCommands: number } => {
  const transaction = client.multi();
  let queuedCommands = 0;
  for (const field of markerFields) {
    transaction.hset(append.key, field, SPEND_MARKER_VALUE);
    queuedCommands += 1;
  }
  for (const [field, delta, total] of totals) {
    if (delta === 0) continue;
    transaction.hset(append.key, field, total);
    queuedCommands += 1;
  }
  transaction.expire(append.key, append.ttlSec);
  queuedCommands += 1;
  return { transaction, queuedCommands };
};

const appendSpendOn = (
  client: IoRedis,
  append: RedisSpendAppend,
) => async (): Promise<WatchRound<void>> => {
  const { numericEntries, markerFields } = planSpendAppend(append);
  await client.watch(append.key);
  const totals = await readSpendTotals(client, append.key, numericEntries);
  const { transaction, queuedCommands } = stageSpendAppend(client, append, markerFields, totals);
  const executed = await transaction.exec();
  if (executed === null) return EXEC_ABORTED;
  requireTransactionResults("Redis spend append", executed, queuedCommands);
  return settled(ok(undefined));
};

const spendCommandsOf = (
  { client, redisCall, watchGuarded }: IoredisConnection,
): Required<Pick<RedisPort, "appendSpend" | "retainSpend">> => ({
  appendSpend: (append) =>
    watchGuarded(`MULTI SPEND-APPEND ${append.key}`, appendSpendOn(client, append)),
  // Through the WATCH gate though it never watches: touching the key would
  // abort an append of this connection that is watching it.
  retainSpend: ({ key, ttlSec }) =>
    watchGuarded(`EXPIRE ${key}`, async () => {
      const renewed = await redisCall(() => `EXPIRE ${key}`, () => client.expire(key, ttlSec));
      return settled(renewed.ok ? ok(undefined) : renewed);
    }),
});

/** One ioredis command connection as the complete host `RedisPort`. */
export const createIoredisRedisPort = (
  client: IoRedis,
  redisFailure: RedisFailure = redisErr,
): RedisPort => {
  const connection: IoredisConnection = {
    client,
    redisCall: redisCallOf(client, redisFailure),
    watchGuarded: createWatchGate(client, redisFailure),
  };
  return {
    ...keyValueCommandsOf(connection),
    ...guardedWriteCommandsOf(connection),
    ...hashAndSetCommandsOf(connection),
    ...spendCommandsOf(connection),
  };
};

/**
 * Test seam: a fake client can inspect the options it receives, without a live
 * Redis. How replies are shaped is no caller's choice: every command here reads
 * the legacy shapes.
 */
export type RedisClientFactory = (redisUrl: string, options: Omit<RedisOptions, "replyMapping">) => IoRedis;

export const requireHitlRedisPort = (redis: RedisPort): HitlRedisPort => {
  const missing = (["compareAndExpire", "setIfValue", "setAllIfValues", "setNxIfPresent"] as const)
    .filter((capability) => redis[capability] === undefined);
  if (missing.length > 0) {
    throw new Error(`hitl: Redis transaction capabilities unavailable: ${missing.join(", ")}`);
  }
  return redis as HitlRedisPort;
};

/**
 * The `error` listener every ioredis client must have: an EventEmitter `error`
 * with no listener throws, so a connection reset would kill the process. The
 * `uncaughtException` handler is registered after startup dials Redis, so it
 * cannot stand in. Logs and returns: ioredis owns reconnection and the host's
 * `ping` probe reports `degraded:redis-disconnected`.
 */
export const attachRedisErrorListener = (
  client: Pick<IoRedis, "on">,
  logger: LogPort | undefined,
  context: Record<string, unknown> = {},
): void => {
  client.on("error", (error: unknown) => {
    logWithoutThrowing(logger, "error", "Redis client connection error", {
      ...context,
      error: safeErrorMessage(error),
    });
  });
};

type ConnectableRedis = Pick<IoRedis, "status" | "connect">;

/** Long enough for an ordinary reconnect, short enough to fail a request promptly. */
const RECONNECT_WAIT_MS = 1_000;
const RECONNECT_POLL_MS = 20;

/**
 * Dial a client that never connected, or give a reconnecting one a moment.
 * `connect()` only on the former: on a connected client it rejects, which would
 * flap the host into `degraded:redis-disconnected` on every probe after the first.
 */
export const ensureConnected = async (client: ConnectableRedis): Promise<void> => {
  if (client.status === "wait") return client.connect();
  for (let waited = 0; client.status !== "ready"; waited += RECONNECT_POLL_MS) {
    if (client.status === "end" || waited >= RECONNECT_WAIT_MS) throw new Error("Redis is not connected");
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_POLL_MS));
  }
};

/** The one `import("ioredis")`, dynamic so an injected factory never loads the driver. */
export const defaultIoredisFactory = async (): Promise<RedisClientFactory> => {
  const { Redis } = await import("ioredis");
  return (redisUrl, options) => {
    const client = new Redis(redisUrl, options);
    // Legacy is the default, but a parameter in the URL outranks every option.
    if (client.options.replyMapping === "legacy") return client;
    client.disconnect();
    throw new Error("the Redis URL must not set replyMapping");
  };
};

/**
 * What the driver would dial for `redisUrl`: its own reading, so none of its URL
 * rules are repeated here. A lazy client opens no connection. `undefined` for a
 * string the driver rejects, which the boot's connect then reports.
 */
export const readRedisTarget = async (redisUrl: string): Promise<RedisTarget | undefined> => {
  const createClient = await defaultIoredisFactory();
  try {
    const { path, host, password } = createClient(redisUrl, { lazyConnect: true }).options;
    return path ? { kind: "socket" } : { kind: "network", host: host ?? "localhost", presentsPassword: Boolean(password) };
  } catch { // unread-failure: the boot connect reports a rejected URL
    return undefined;
  }
};

/**
 * A Redis that stops answering but keeps its connection open would otherwise
 * hold every caller until TCP gives up, minutes later. Not ioredis's
 * socket timeout: its timer outlives a reconnect and then drops the new connection.
 */
export const REDIS_COMMAND_TIMEOUT_MS = 5_000;

/**
 * A command reported as failed must not run after a reconnect: an additive write
 * would double, and a claim would be held by nobody. So nothing unanswered is
 * resent, and nothing waits inside ioredis, whose queue sends a command even
 * after it timed out; `ensureConnected` waits before the command is issued.
 */
export const REDIS_COMMAND_OPTIONS = {
  maxRetriesPerRequest: 3,
  commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
  autoResendUnfulfilledCommands: false,
  enableOfflineQueue: false,
  lazyConnect: true,
} as const satisfies RedisOptions;

/** ioredis has no error class for it; `redis-silence.test.ts` holds the text to the real driver. */
const isCommandTimeout = (error: unknown): boolean =>
  error instanceof Error && error.message === "Command timed out";

/**
 * QUIT a connected client, or drop the connection when Redis does not answer,
 * which is still reported. A connection already gone is not a failure.
 */
export const quitOrDrop = async (client: Pick<IoRedis, "status" | "quit" | "disconnect">): Promise<void> => {
  if (client.status !== "ready") return client.disconnect();
  try {
    await client.quit();
  } catch (error) {
    client.disconnect();
    if (isCommandTimeout(error)) throw error;
  }
};

/**
 * ioredis gives URL credentials precedence over `RedisOptions`, so the scoped
 * identity must replace the URL userinfo; otherwise inherited admin userinfo
 * would silently authenticate the worker as admin. Every connection a worker
 * opens with its scoped credential is built here.
 */
export const bindRedisAclCredential = (
  redisUrl: string,
  credential: RedisAclCredential,
): string => {
  const scopedUrl = new URL(redisUrl);
  scopedUrl.username = credential.username;
  scopedUrl.password = credential.password;
  return scopedUrl.toString();
};

/**
 * Dials the lazy client on first use. A ping that times out also replaces the
 * connection: a server that vanished, as in a failover, never closes it.
 */
export const pingPortOf = (
  client: Pick<IoRedis, "status" | "connect" | "ping" | "disconnect">,
  failure: (error: unknown) => HostError,
): RedisConnectivityPort => ({
  ping: async () => {
    try {
      await ensureConnected(client);
      await client.ping();
      return ok(undefined);
    } catch (error) {
      if (isCommandTimeout(error)) client.disconnect(true);
      return err(failure(error));
    }
  },
});

/**
 * @param aclCredential  per-tenant ACL credential (ADR-0067): the worker connects
 *   as its own `~fugue:<tenant>:*` user, so Redis refuses cross-tenant keys with
 *   NOPERM. Absent: the `redisUrl` credential (single-tenant).
 * @param logger  for connection `error` events; absent, they still reach stderr.
 */
export const createRedisConnectivity = async (
  redisUrl: string,
  aclCredential?: RedisAclCredential,
  createClient?: RedisClientFactory,
  logger?: LogPort,
): Promise<Result<RedisConnectivityBundle, HostError>> => {
  try {
    const makeClient = createClient ?? (await defaultIoredisFactory());
    const clientUrl = aclCredential === undefined
      ? redisUrl
      : bindRedisAclCredential(redisUrl, aclCredential);
    const client = makeClient(clientUrl, {
      ...REDIS_COMMAND_OPTIONS,
      // The scoped ACL deliberately denies INFO; do not ask ioredis to use it as
      // a readiness probe. The host's explicit PING remains the startup gate.
      ...(aclCredential === undefined ? {} : { enableReadyCheck: false }),
    });

    // Before any command: the initial dial fails between construction and the first ping.
    attachRedisErrorListener(client, logger);

    const port = pingPortOf(client, (e) => redisErr("PING at startup", e));
    const redis = createIoredisRedisPort(client);

    return ok({
      port,
      redis,
      disconnect: () => quitOrDrop(client),
    });
  } catch (e) {
    return err(redisErr("Redis client initialization", e));
  }
};

/**
 * Best-effort disconnect on an entrypoint's startup-failure path. Uses
 * `console`, not the logger, which may be part of the failed bootstrap; this
 * diagnostic must not displace the error being rethrown.
 */
export const disconnectRedisQuietly = async (
  disconnect: () => Promise<void>,
): Promise<void> => {
  try {
    await disconnect();
  } catch (disconnectErr) {
    try {
      console.error(JSON.stringify({
        level: "error",
        msg: "Failed to disconnect Redis during error cleanup",
        error: safeErrorMessage(disconnectErr),
        ts: new Date().toISOString(),
      }));
    } catch { // unread-failure: the console itself failed here
      // Cleanup diagnostics must never replace the authoritative startup error.
    }
  }
};
