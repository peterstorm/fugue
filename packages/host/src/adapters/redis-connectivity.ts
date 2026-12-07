/**
 * ioredis-backed Redis connectivity adapter — SHARED by Redis-using entrypoints.
 *
 * The single-tenant binary (`main.ts`), per-tenant worker (`worker-main.ts`),
 * and supervisor (`main-supervisor.ts`) need the SAME `RedisPort` over ioredis.
 * The worker's only delta is an optional per-tenant ACL credential (ADR-0067);
 * the supervisor composes privileged pub/sub, ACL, and audit capabilities around
 * the same data-port factory. A command or transaction fix therefore lands once.
 *
 * Side-effectful (it dials Redis), so it lives in `adapters/` (imperative shell),
 * never in `domain/`. The dynamic `import("ioredis")` keeps the driver out of the
 * module graph for tests that never connect.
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
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
// Type-only — erased at compile time, so importing this module loads NO ioredis
// at runtime. The driver is pulled by the dynamic `import("ioredis")` in the
// default factory ONLY, never for a caller that injects its own client factory.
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

/**
 * A Redis ACL credential pair. STRUCTURAL on purpose — any `{ username, password }`
 * (e.g. the worker's `AclCredential`, minted from the supervisor's spawn-env
 * handoff) satisfies it, so this adapter need not depend on the worker bootstrap.
 */
export interface RedisAclCredential {
  readonly username: string;
  readonly password: string;
}

/** The wired connectivity bundle: a startup probe port, the data port, and teardown. */
export interface RedisConnectivityBundle {
  readonly port: RedisConnectivityPort;
  readonly redis: RedisPort;
  /** Teardown — resolves once the client has quit; the result is not meant to be consumed. */
  readonly disconnect: () => Promise<void>;
}

/**
 * Wrap a thrown ioredis error into the `redis-unavailable` HostError at the port
 * boundary, naming the `operation` (the Redis verb + key) without leaking a value.
 * One helper so every `RedisPort` method maps failures identically.
 */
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
 * How many WATCH rounds an optimistic transaction gets. A null EXEC proves a
 * watched key changed and nothing committed, so the round is safe to repeat,
 * but a key another writer keeps changing must not hold the connection's
 * transaction queue forever: after this many aborted rounds the operation
 * fails with the port's typed Redis failure.
 */
export const WATCHED_EXEC_ROUNDS = 16;

/** What an operation whose every round aborted fails with, inside the port's `redis-unavailable` operation text. */
export const WATCH_ROUNDS_EXHAUSTED = `a watched key changed before EXEC on each of ${WATCHED_EXEC_ROUNDS} rounds`;

/**
 * One round of a transaction run behind the gate: settled with the
 * operation's result, or aborted by a watched key's change (a null EXEC,
 * which has already cleared the WATCH, so nothing is left to UNWATCH).
 */
type WatchRound<T> = { readonly kind: "settled"; readonly result: Result<T, HostError> } | { readonly kind: "exec-aborted" };

const settled = <T,>(result: Result<T, HostError>): WatchRound<T> => ({ kind: "settled", result });
const EXEC_ABORTED: WatchRound<never> = Object.freeze({ kind: "exec-aborted" });

/**
 * Run one transaction behind the connection's serialized transaction gate,
 * round by round: the gate repeats an aborted round, at most
 * WATCHED_EXEC_ROUNDS times in all, then answers the port's Err. A body that
 * never retries (a compare that fails on a changed key, a MULTI with no
 * WATCH) settles on its first round.
 */
type WatchGuarded = <T>(
  operation: string,
  round: () => Promise<WatchRound<T>>,
) => Promise<Result<T, HostError>>;

/** One ioredis command connection with its call wrapper and transaction gate:
 *  what every per-operation builder below composes its port methods from. */
interface IoredisConnection {
  readonly client: IoRedis;
  readonly redisCall: RedisCall;
  readonly watchGuarded: WatchGuarded;
}

const redisCallOf = (redisFailure: RedisFailure): RedisCall =>
  async (describe, run) => {
    try {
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
 * The connection's WATCH gate. It owns the round bound, so no transaction on
 * the connection can retry an aborted EXEC without it. WATCH state is
 * per-connection, so a failed UNWATCH cleanup poisons the connection: every
 * later guarded call fails fast with the recorded diagnostic instead of
 * running on stale WATCH state.
 */
const createWatchGate = (client: IoRedis, redisFailure: RedisFailure): WatchGuarded => {
  const serializeTransaction = createTransactionQueue();
  let poisonedWatchFailure: HostError | null = null;
  return (operation, round) =>
    serializeTransaction(async () => {
      if (poisonedWatchFailure !== null) return err(poisonedWatchFailure);
      try {
        for (let attempt = 0; attempt < WATCHED_EXEC_ROUNDS; attempt++) {
          const outcome = await round();
          if (outcome.kind === "settled") return outcome.result;
        }
        return err(redisFailure(operation, new Error(WATCH_ROUNDS_EXHAUSTED)));
      } catch (error) {
        try {
          await client.unwatch();
        } catch (cleanupError) {
          poisonedWatchFailure = redisFailure(
            `${operation}; primary failure: ${safeErrorMessage(error)}; UNWATCH cleanup failure: ${safeErrorMessage(cleanupError)}; optimistic transactions disabled on this connection`,
            cleanupError,
          );
          return err(poisonedWatchFailure);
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
 * One round: WATCH the guard keys, settle `false` unless every one still
 * holds its expected value, then stage every SET in one MULTI. A null EXEC
 * means a guard changed under us, so the round aborts and the gate repeats
 * the whole check-and-set (bounded). Shared by
 * `setIfValue` (one guard, one write) and `setAllIfValues` (its general
 * form); each keeps its own operation label. Both lists are non-empty: a
 * WATCH of no key is a Redis error, and an EXEC of no write would answer a
 * commit that wrote nothing. A command error in the EXEC reply is thrown into
 * `watchGuarded`, which answers it as the port's Err.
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
  // EXEC answers one reply per staged SET; the first command error, in staging order, is thrown before any reply is read.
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

/** What a SET NX under a present guard came to. */
type SetNxIfPresentOutcome = "not-present" | "created" | "exists";

/** One round of SET `key` NX under a WATCH on `guardKey`, only while the guard key exists. */
const setNxIfPresentOn = (
  client: IoRedis,
  guardKey: string,
  key: string,
  value: string,
  expiresInSec: number,
) => async (): Promise<WatchRound<SetNxIfPresentOutcome>> => {
  await client.watch(guardKey);
  if (await client.get(guardKey) === null) {
    await client.unwatch();
    return settled<SetNxIfPresentOutcome>(ok("not-present"));
  }
  const executed = await client.multi().set(key, value, "EX", expiresInSec, "NX").exec();
  if (executed === null) return EXEC_ABORTED;
  const [commandError, created] = executed[0] ?? [];
  if (commandError !== null) throw commandError;
  return settled<SetNxIfPresentOutcome>(ok(created === "OK" ? "created" : "exists"));
};

/** Plain string-key commands: one Redis call each, no transaction. */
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

/** Hash and set commands. */
const hashAndSetCommandsOf = (
  { client, redisCall }: IoredisConnection,
): Pick<RedisPort, "hGetAll" | "hSet" | "sAdd" | "sRem" | "sMembers"> => ({
  hGetAll: (key) => redisCall(() => `HGETALL ${key}`, () => client.hgetall(key)),
  // Field write and key TTL are ONE transaction whenever a TTL is asked for
  // (see the port doc): a crash between a bare HSET and a following EXPIRE
  // leaves the key immortal. `requireTransactionResults` proves both queued
  // commands ran and neither reported an error — a queued-command failure
  // throws and `redisCall` converts it, so a partially-applied transaction
  // can never be reported as success.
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

/** The optimistic (WATCH-guarded) compare-and-write commands. */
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
      watchGuarded(`SETNX-IF-PRESENT ${guardKey} -> ${key}`, setNxIfPresentOn(client, guardKey, key, value, opts.expiresInSec)),
  };
};

/** One numeric spend field and the delta an append adds to it. */
type SpendNumericEntry = readonly [field: string, delta: number];
/** One numeric spend field, its delta and the saturated total it becomes. */
type SpendTotal = readonly [field: string, delta: number, total: number];

/** What a spend append stages, settled before any WATCH is issued. */
interface SpendAppendPlan {
  readonly numericEntries: readonly SpendNumericEntry[];
  readonly markerFields: readonly string[];
}

/**
 * Validate the delta's numeric fields and encode every marker field. Done
 * before WATCH so hostile model text cannot leave optimistic transaction
 * state on the shared command connection.
 */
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
  const currentValues = await Promise.all(
    numericEntries.map(([field]) => client.hget(key, field)),
  );
  return numericEntries.map(([field, delta], index) => {
    const raw = currentValues[index];
    const current = raw === null ? 0 : parseSpendRecordInteger(raw);
    if (current === undefined) {
      throw new Error(`Redis spend append found malformed ${field} value '${raw}'`);
    }
    return [field, delta, delta === 0 ? current : addSpendRecordInteger(current, delta)] as const;
  });
};

/** Stage markers, changed totals and the optional TTL in one MULTI, counting
 *  the queued commands so the EXEC reply can be proved complete. */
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
  if (append.ttlSec !== undefined) {
    transaction.expire(append.key, append.ttlSec);
    queuedCommands += 1;
  }
  return { transaction, queuedCommands };
};

/**
 * One round of a spend append: plan (pure, before any WATCH), then WATCH,
 * read, stage and EXEC. A null EXEC means the hash moved, so the round aborts
 * and the gate repeats it (bounded).
 */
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

/** The Spend Ledger's transactional commands. */
const spendCommandsOf = (
  { client, redisCall, watchGuarded }: IoredisConnection,
): Required<Pick<RedisPort, "appendSpend" | "commitCheckpointAndRetainSpend">> => ({
  appendSpend: (append) =>
    watchGuarded(`MULTI SPEND-APPEND ${append.key}`, appendSpendOn(client, append)),
  // Routed through `watchGuarded`, not bare `serializeTransaction`: WATCH state
  // is per-CONNECTION, so once a prior transaction's own UNWATCH cleanup has
  // failed, every later transaction on this shared connection is unreliable —
  // not only the WATCH-issuing ones. Sharing the gate keeps the port's
  // "poisoned ⇒ fail fast with the recorded diagnostic" rule uniform instead
  // of surfacing a generic aborted-EXEC error from this one method.
  commitCheckpointAndRetainSpend: (commit) =>
    watchGuarded("Redis checkpoint/spend retention", async () => settled(await
      redisCall(
        () =>
          `MULTI CHECKPOINT-SPEND-RETENTION ${commit.checkpointKey} ${commit.spendKey}`,
        async () => {
          const executed = requireTransactionResults(
            "Redis checkpoint/spend retention",
            await client
              .multi()
              .set(
                commit.checkpointKey,
                commit.checkpointValue,
                "EX",
                commit.checkpointTtlSec,
              )
              .expire(commit.spendKey, commit.spendTtlSec)
              .exec(),
            2,
          );
          return (executed[0]?.[1] ?? null) as string | null;
        },
      ),
    )),
});

/**
 * Adapt one ioredis command connection to the complete host `RedisPort`.
 * WATCH state and error conversion live here so every binary shares the same
 * optimistic-transaction, cleanup, and multi-key command contracts.
 */
export const createIoredisRedisPort = (
  client: IoRedis,
  redisFailure: RedisFailure = redisErr,
): RedisPort => {
  const connection: IoredisConnection = {
    client,
    redisCall: redisCallOf(redisFailure),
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
 * Factory for the underlying ioredis client. INJECTED so a unit test can supply a
 * fake client — and inspect the options it receives (e.g. the per-tenant ACL
 * credential override) — without a live Redis. Defaults to `defaultIoredisFactory`,
 * which dynamically imports ioredis so the driver is loaded ONLY when no factory is
 * injected. This single seam makes every behavioral invariant of the wired ports
 * (the `status === "wait"` connect guard, the credential override, the atomic
 * `SET … EX … NX` acquire) testable against a fake.
 */
export type RedisClientFactory = (redisUrl: string, options: RedisOptions) => IoRedis;

export const requireHitlRedisPort = (redis: RedisPort): HitlRedisPort => {
  const missing = (["compareAndExpire", "setIfValue", "setAllIfValues", "setNxIfPresent"] as const)
    .filter((capability) => redis[capability] === undefined);
  if (missing.length > 0) {
    throw new Error(`hitl: Redis transaction capabilities unavailable: ${missing.join(", ")}`);
  }
  return redis as HitlRedisPort;
};

/**
 * Attach the `error` listener every ioredis client MUST have.
 *
 * `Redis` is an `EventEmitter`, and Node's contract for an `error` event with
 * NO listener is to throw it. So a connection reset, a failed reconnect, or an
 * ACL disconnect does not degrade this host — it kills the process. That is not
 * a hypothetical: nothing in `packages/host/src` attached one before, on any of
 * the client construction sites, and the process-wide `uncaughtException`
 * handler cannot stand in for it (it is registered inside `createHost`, AFTER
 * `executeStartup` has already dialled Redis, and it exits the process anyway).
 *
 * The handler logs and returns, deliberately. ioredis owns reconnection, and
 * the host reports `degraded:redis-disconnected` from its own `ping` probe —
 * the defect being closed here is the CRASH, not the absence of a recovery
 * policy, and inventing one here would be a second, unreviewed decision.
 *
 * `logWithoutThrowing` is the reporting channel because it is the one that
 * cannot itself become the failure: an absent or throwing logger falls back to
 * stderr, so this is never silent.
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

/**
 * THE lazy-connect guard, shared by every command site in this package.
 *
 * `lazyConnect: true` leaves a client in the "wait" state until something dials
 * it. The guard must be conditional: after the initial connection ioredis owns
 * reconnection, and calling `connect()` on an already-connected client REJECTS —
 * which would make every probe after the first falsely report Redis dead and
 * flap the host into `degraded:redis-disconnected`.
 *
 * One helper rather than five hand-copies for the same reason
 * `attachRedisErrorListener` and `defaultIoredisFactory` are shared: both test
 * files already describe this as a single named invariant ("the `status ===
 * "wait"` connect guard"), and a future edit — a new ioredis status to
 * account for — should be one change, not a five-site grep that can miss one.
 */
export const ensureConnected = async (
  client: Pick<IoRedis, "status" | "connect">,
): Promise<void> => {
  if (client.status === "wait") await client.connect();
};

/**
 * THE default ioredis factory, shared by every client-construction site in this
 * package. Exported so `redis-bundle.ts` cannot grow a second `import("ioredis")`
 * that drifts from this one — the same reason `attachRedisErrorListener` is
 * shared rather than repeated. Dynamic so the driver stays out of the module
 * graph for a caller that injects its own factory.
 */
export const defaultIoredisFactory = async (): Promise<RedisClientFactory> => {
  const { Redis } = await import("ioredis");
  return (redisUrl, options) => new Redis(redisUrl, options);
};

/** Replace inherited URL userinfo with the worker's scoped ACL identity.
 *
 * ioredis gives URL credentials precedence over `RedisOptions` credentials. The
 * override therefore has to happen in an owned URL before client construction;
 * retaining privileged admin userinfo would silently authenticate the worker as
 * admin even when scoped options were supplied.
 */
const bindRedisAclCredential = (
  redisUrl: string,
  credential: RedisAclCredential,
): string => {
  const scopedUrl = new URL(redisUrl);
  scopedUrl.username = credential.username;
  scopedUrl.password = credential.password;
  return scopedUrl.toString();
};

/**
 * Construct the ioredis-backed connectivity bundle.
 *
 * @param redisUrl       the connection URL (may carry inherited credentials).
 * @param aclCredential  OPTIONAL per-tenant ACL credential (ADR-0067). When set,
 *   its username/password REPLACE any inherited userinfo in an owned URL, so the
 *   worker authenticates as its OWN `~fugue:<tenant>:*`-scoped user and a
 *   cross-tenant key access is refused by Redis with NOPERM. Absent ⇒ connect with
 *   the `redisUrl` credential (ACL disabled / single-tenant deployment).
 * @param createClient   OPTIONAL ioredis client factory (test seam). Defaults to
 *   the dynamic-import ioredis factory; a unit test injects a fake.
 * @param logger         OPTIONAL log port for connection-level `error` events.
 *   Optional rather than required so the entrypoints need no change to be made
 *   crash-safe; absent, `logWithoutThrowing` still reports to stderr, so the
 *   event is never swallowed. Passing a real logger only upgrades the channel.
 */
export const createRedisConnectivity = async (
  redisUrl: string,
  aclCredential?: RedisAclCredential,
  createClient?: RedisClientFactory,
  logger?: LogPort,
): Promise<Result<RedisConnectivityBundle, HostError>> => {
  try {
    // The client comes from the injected factory (default: ioredis, dynamically
    // imported so the driver stays out of the module graph for a caller that
    // injects its own factory).
    const makeClient = createClient ?? (await defaultIoredisFactory());
    const clientUrl = aclCredential === undefined
      ? redisUrl
      : bindRedisAclCredential(redisUrl, aclCredential);
    const client = makeClient(clientUrl, {
      maxRetriesPerRequest: 3,
      // Additive MULTI/EXEC acknowledgement is ambiguous: replay can double spend.
      autoResendUnfulfilledCommands: false,
      lazyConnect: true,
      // The scoped ACL deliberately denies INFO; do not ask ioredis to use it as
      // a readiness probe. The host's explicit PING remains the startup gate.
      ...(aclCredential === undefined ? {} : { enableReadyCheck: false }),
    });

    // BEFORE any command can be issued: the window between construction and the
    // first `ping` is exactly where the initial dial fails, and an unlistened
    // `error` there is the crash this closes.
    attachRedisErrorListener(client, logger);

    const port: RedisConnectivityPort = {
      ping: async () => {
        try {
          // The shared guard: conditional because calling `connect()` on an
          // already-connected client rejects, which would flap the host into
          // `degraded:redis-disconnected` on every probe after the first.
          await ensureConnected(client);
          await client.ping();
          return ok(undefined);
        } catch (e) {
          return err(redisErr("PING at startup", e));
        }
      },
    };

    const redis = createIoredisRedisPort(client);

    return ok({
      port,
      redis,
      disconnect: async () => {
        await client.quit();
      },
    });
  } catch (e) {
    return err(redisErr("Redis client initialization", e));
  }
};

/**
 * Best-effort Redis disconnect on an entrypoint's error path.
 *
 * The single cleanup encoding both `main.ts` and `worker-main.ts` use on their
 * startup-failure path. It goes to `console`
 * rather than the structured logger deliberately: the logger may itself be part
 * of the failed bootstrap, and this diagnostic must not be able to displace the
 * original error being rethrown.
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
    } catch {
      // Cleanup diagnostics must never replace the authoritative startup error.
    }
  }
};
