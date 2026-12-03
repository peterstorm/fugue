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

export const createMemoryRedis = (options: { readonly now?: () => number } = {}): MemoryRedis => {
  const now = options.now ?? Date.now;
  const strings = new Map<string, string>();
  const expiries = new Map<string, number>();
  const sets = new Map<string, Set<string>>();
  let writes = 0;

  const evictExpired = (): void => {
    const at = now();
    for (const [key, expiresAtMs] of expiries) {
      if (at < expiresAtMs) continue;
      strings.delete(key);
      expiries.delete(key);
    }
  };
  const expireAt = (key: string, opts: ExpiryOpts): void => {
    const ms = opts?.expiresInMs ?? (opts?.expiresInSec === undefined ? undefined : opts.expiresInSec * 1_000);
    if (ms === undefined) expiries.delete(key);
    else expiries.set(key, now() + ms);
  };
  const put = (key: string, value: string, opts: ExpiryOpts): void => {
    writes += 1;
    strings.set(key, value);
    expireAt(key, opts);
  };
  const exists = (key: string): boolean => strings.has(key) || (sets.get(key)?.size ?? 0) > 0;
  /** A string key and its expiry gone together. */
  const dropString = (key: string): void => {
    strings.delete(key);
    expiries.delete(key);
  };
  /** DEL of one key, whatever its type: whether it existed. */
  const drop = (key: string): boolean => {
    const present = exists(key);
    dropString(key);
    sets.delete(key);
    return present;
  };
  const setOf = (key: string): Set<string> => {
    const existing = sets.get(key);
    if (existing !== undefined) return existing;
    const created = new Set<string>();
    sets.set(key, created);
    return created;
  };
  /** Refuses a bad expiry first, then evicts, then runs `command` with no await between: one atomic step. */
  const command = async <T>(opts: ExpiryOpts, run: () => Result<T, HostError> | Promise<Result<T, HostError>>): Promise<Result<T, HostError>> => {
    const refused = refusedExpiryOf(opts);
    if (refused !== undefined) return err(refused);
    evictExpired();
    return run();
  };

  const guarded = mapGuardedWrites(strings, (write) => {
    writes += 1;
    expireAt(write.key, write.opts);
  });
  const setAllIfValues: HitlRedisPort["setAllIfValues"] = async (guards, staged) => {
    const refused = staged.map((write) => refusedExpiryOf(write.opts)).find((fault) => fault !== undefined);
    if (refused !== undefined) return err(refused);
    evictExpired();
    return guarded.setAllIfValues(guards, staged);
  };

  const port: MemoryRedisPort = {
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
    sAdd: (key, member) =>
      command(undefined, () => {
        const set = setOf(key);
        const added = set.has(member) ? 0 : 1;
        set.add(member);
        return ok(added);
      }),
    sRem: (key, member) => command(undefined, () => ok(sets.get(key)?.delete(member) === true ? 1 : 0)),
    sMembers: (key) => command(undefined, () => ok([...(sets.get(key) ?? [])])),
    setNx: (key, value, opts) =>
      command(opts, () => {
        if (strings.has(key)) return ok(false);
        put(key, value, opts);
        return ok(true);
      }),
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
        if (!exists(guardKey)) return ok("not-present" as const);
        if (strings.has(key)) return ok("exists" as const);
        put(key, value, opts);
        return ok("created" as const);
      }),
  };

  const live = (): ReadonlyMap<string, string> => {
    evictExpired();
    return strings;
  };

  return {
    port,
    seed: (key, value, expiresInSec) => {
      strings.set(key, value);
      expireAt(key, expiresInSec === undefined ? undefined : { expiresInSec });
    },
    keys: () => [...live().keys()],
    value: (key) => live().get(key),
    entries: (prefix) => new Map([...live()].filter(([key]) => key.startsWith(prefix))),
    ttlSecOf: (key) => {
      const expiresAtMs = live().has(key) ? expiries.get(key) : undefined;
      return expiresAtMs === undefined ? undefined : Math.floor((expiresAtMs - now()) / 1_000);
    },
    writes: () => writes,
  };
};
