/**
 * The adapter tests' one in-memory RedisPort: Redis's string, set and guarded
 * transaction semantics over Maps, with every transaction method a
 * HitlRedisPort requires, so the same fake serves a plain RedisPort consumer,
 * requireHitlRedisPort and the production custody store alike.
 *
 *   - Expiry is judged by `now` (the wall clock by default), as Redis judges by
 *     its server clock: a key past its expiry is gone on the next command.
 *   - An EX or PX that is not a positive whole number is refused, nothing
 *     written, as Redis refuses it ("value is not an integer or out of range").
 *   - The guarded transaction is the host tests' shared mapGuardedWrites
 *     (src/domain/__tests__/fixtures/map-guarded-writes.ts), the same one the HITL
 *     adapters' fakes use: every guard read, then every write made, in one
 *     synchronous step, all or nothing. `setIfValue` is its one-guard,
 *     one-write case, as in the production adapter.
 *
 * The inspection half reads what a test arranges or asserts on: the live keys
 * and their bytes, the whole seconds left on a key, and the count of string
 * writes the port made (a `seed` is the test's own arrangement and counts
 * none).
 */

import { err, ok, type Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import { mapGuardedWrites } from "../../../domain/__tests__/fixtures/map-guarded-writes.js";
import type { HitlRedisPort, RedisPort } from "../../../ports.js";

/** A RedisPort whose transaction methods are all present: a HitlRedisPort too. */
export type MemoryRedisPort = RedisPort & HitlRedisPort;

export type MemoryRedis = {
  readonly port: MemoryRedisPort;
  /** A raw SET, optionally with an EX, as another writer would leave the key: not counted as a write. */
  readonly seed: (key: string, value: string, expiresInSec?: number) => void;
  /** Every live string key. */
  readonly keys: () => readonly string[];
  /** The live bytes under `key`. */
  readonly value: (key: string) => string | undefined;
  /** Every live string key under `prefix`, with its bytes. */
  readonly entries: (prefix: string) => ReadonlyMap<string, string>;
  /** Whole seconds left on a live key; undefined for an absent key or one with no expiry. */
  readonly ttlSecOf: (key: string) => number | undefined;
  /** How many string writes the port has made. */
  readonly writes: () => number;
};

type ExpiryOpts = { readonly expiresInSec?: number; readonly expiresInMs?: number } | undefined;

/** Redis refuses an EX or PX that is not a positive whole number and writes nothing. */
const refusedExpiryOf = (opts: ExpiryOpts): HostError | undefined => {
  const amount = opts?.expiresInMs ?? opts?.expiresInSec;
  return amount === undefined || (Number.isInteger(amount) && amount > 0)
    ? undefined
    : { kind: "redis-unavailable", operation: `SET with expiry ${String(amount)}: ERR value is not an integer or out of range` };
};

/** A SCAN MATCH glob (`*`, `?`) as an anchored pattern. */
const globOf = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);

type Command = <T>(opts: ExpiryOpts, run: () => Result<T, HostError>) => Promise<Result<T, HostError>>;

/** The keys and their expiries, as a Redis server holds them. */
const createStore = (now: () => number) => {
  const strings = new Map<string, string>();
  const expiries = new Map<string, number>();
  const sets = new Map<string, Set<string>>();
  let writes = 0;

  /** A string key and its expiry gone together. */
  const dropString = (key: string): void => {
    strings.delete(key);
    expiries.delete(key);
  };
  const evictExpired = (): void => {
    const at = now();
    for (const [key, expiresAtMs] of expiries) if (at >= expiresAtMs) dropString(key);
  };
  const expireAt = (key: string, opts: ExpiryOpts): void => {
    const ms = opts?.expiresInMs ?? (opts?.expiresInSec === undefined ? undefined : opts.expiresInSec * 1_000);
    if (ms === undefined) expiries.delete(key);
    else expiries.set(key, now() + ms);
  };
  const countWrite = (key: string, opts: ExpiryOpts): void => {
    writes += 1;
    expireAt(key, opts);
  };
  const exists = (key: string): boolean => strings.has(key) || (sets.get(key)?.size ?? 0) > 0;
  /** Refuses a bad expiry first, then evicts, then runs `run` with no await between: one atomic step. */
  const command: Command = async (opts, run) => {
    const refused = refusedExpiryOf(opts);
    if (refused !== undefined) return err(refused);
    evictExpired();
    return run();
  };
  return {
    strings, sets, expiries, exists, dropString, evictExpired, expireAt, countWrite, command,
    put: (key: string, value: string, opts: ExpiryOpts): void => {
      strings.set(key, value);
      countWrite(key, opts);
    },
    writes: () => writes,
  };
};
type Store = ReturnType<typeof createStore>;

const keyCommands = ({ strings, sets, exists, dropString, put, command }: Store): Pick<MemoryRedisPort, "get" | "set" | "del" | "scan" | "setNx"> => {
  /** DEL of one key, whatever its type: whether it existed. */
  const drop = (key: string): boolean => {
    const present = exists(key);
    dropString(key);
    sets.delete(key);
    return present;
  };
  return {
    get: (key) => command(undefined, () => ok(strings.get(key) ?? null)),
    set: (key, value, opts) =>
      command(opts, () => {
        put(key, value, opts);
        return ok("OK");
      }),
    del: (key, ...more) => command(undefined, () => ok([key, ...more].map(drop).filter((present) => present).length)),
    scan: (pattern) =>
      command(undefined, () => {
        const matching = globOf(pattern);
        return ok({ cursor: "0", keys: [...new Set([...strings.keys(), ...sets.keys()])].filter((key) => exists(key) && matching.test(key)) });
      }),
    setNx: (key, value, opts) =>
      command(opts, () => {
        if (strings.has(key)) return ok(false);
        put(key, value, opts);
        return ok(true);
      }),
  };
};

const setCommands = ({ sets, command }: Store): Pick<MemoryRedisPort, "sAdd" | "sRem" | "sMembers"> => ({
  sAdd: (key, member) =>
    command(undefined, () => {
      const set = sets.get(key) ?? new Set<string>();
      const added = set.has(member) ? 0 : 1;
      sets.set(key, set.add(member));
      return ok(added);
    }),
  sRem: (key, member) => command(undefined, () => ok(sets.get(key)?.delete(member) === true ? 1 : 0)),
  sMembers: (key) => command(undefined, () => ok([...(sets.get(key) ?? [])])),
});

const guardedCommands = (
  { strings, exists, dropString, evictExpired, expireAt, countWrite, put, command }: Store,
): Pick<MemoryRedisPort, "compareAndDelete" | "compareAndExpire" | "setIfValue" | "setAllIfValues" | "setNxIfPresent"> => {
  const guarded = mapGuardedWrites(strings, (write) => countWrite(write.key, write.opts));
  const setAllIfValues: HitlRedisPort["setAllIfValues"] = async (guards, staged) => {
    const refused = staged.map((write) => refusedExpiryOf(write.opts)).find((fault) => fault !== undefined);
    if (refused !== undefined) return err(refused);
    evictExpired();
    return guarded.setAllIfValues(guards, staged);
  };
  return {
    compareAndDelete: (key, expected) =>
      command(undefined, () => {
        if (strings.get(key) !== expected) return ok(false);
        dropString(key);
        return ok(true);
      }),
    compareAndExpire: (key, expected, expiresInSec) =>
      command({ expiresInSec }, () => {
        if (strings.get(key) !== expected) return ok(false);
        expireAt(key, { expiresInSec });
        return ok(true);
      }),
    setIfValue: (guardKey, expectedValue, key, value, opts) => setAllIfValues([{ key: guardKey, expectedValue }], [{ key, value, opts }]),
    setAllIfValues,
    setNxIfPresent: (guardKey, key, value, opts) =>
      command(opts, () => {
        if (!exists(guardKey) || opts.guardIn?.includes(strings.get(guardKey) ?? "") === false) return ok("not-present" as const);
        if (strings.has(key)) return ok("exists" as const);
        put(key, value, opts);
        return ok("created" as const);
      }),
  };
};

export const createMemoryRedis = ({ now = Date.now }: { readonly now?: () => number } = {}): MemoryRedis => {
  const store = createStore(now);
  const live = (): ReadonlyMap<string, string> => {
    store.evictExpired();
    return store.strings;
  };
  return {
    port: { ...keyCommands(store), ...setCommands(store), ...guardedCommands(store) },
    seed: (key, value, expiresInSec) => {
      store.strings.set(key, value);
      store.expireAt(key, expiresInSec === undefined ? undefined : { expiresInSec });
    },
    keys: () => [...live().keys()],
    value: (key) => live().get(key),
    entries: (prefix) => new Map([...live()].filter(([key]) => key.startsWith(prefix))),
    ttlSecOf: (key) => {
      const expiresAtMs = live().has(key) ? store.expiries.get(key) : undefined;
      return expiresAtMs === undefined ? undefined : Math.floor((expiresAtMs - now()) / 1_000);
    },
    writes: store.writes,
  };
};
