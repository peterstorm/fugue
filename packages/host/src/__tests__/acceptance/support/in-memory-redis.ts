/** An in-memory RedisPort and HitlRedisPort, with an observed and interceptable edge. */

import { ok } from "@fuguejs/framework";
import type { HitlRedisPort, RedisExpiry, RedisPort, RedisValueGuard } from "../../../ports.js";

// ── Storage: in-memory Redis ─────────────────────────────────────────────────

type StoredValue = { readonly value: string; readonly expiresAtMs?: number };

/** A RedisPort whose transaction and hash methods are all present, so it is also a HitlRedisPort. */
export type InMemoryRedisPort = RedisPort &
  HitlRedisPort & {
    readonly hGetAll: NonNullable<RedisPort["hGetAll"]>;
    readonly hSet: NonNullable<RedisPort["hSet"]>;
  };

export type InMemoryRedis = {
  readonly redis: InMemoryRedisPort;
  /** Every live string key (optionally under a prefix) with its stored bytes. */
  readonly entries: (prefix?: string) => readonly { readonly key: string; readonly value: string }[];
  /** Whole seconds left on a live key, or undefined for an absent or non-expiring key. */
  readonly ttlSecOf: (key: string) => number | undefined;
};

type StoredHash = { readonly fields: Map<string, string>; expiresAtMs?: number };

type ExpiryOptions = RedisExpiry | { readonly expiresInSec?: number };

/** The in-memory keyspace every command group reads and writes; expired strings are evicted on read. */
type RedisKeyspace = {
  readonly strings: Map<string, StoredValue>;
  readonly hashes: Map<string, StoredHash>;
  readonly sets: Map<string, Set<string>>;
  readonly live: (key: string) => string | undefined;
  readonly put: (key: string, value: string, opts?: ExpiryOptions) => void;
};

const expiryOf = (opts: ExpiryOptions | undefined): number | undefined => {
  if (opts?.expiresInSec !== undefined) return Date.now() + opts.expiresInSec * 1000;
  if (opts !== undefined && "expiresInMs" in opts && opts.expiresInMs !== undefined) return Date.now() + opts.expiresInMs;
  return undefined;
};

const createRedisKeyspace = (): RedisKeyspace => {
  const strings = new Map<string, StoredValue>();
  const live = (key: string): string | undefined => {
    const stored = strings.get(key);
    if (stored === undefined) return undefined;
    if (stored.expiresAtMs !== undefined && stored.expiresAtMs <= Date.now()) {
      strings.delete(key);
      return undefined;
    }
    return stored.value;
  };
  const put = (key: string, value: string, opts?: ExpiryOptions): void => {
    const expiresAtMs = expiryOf(opts);
    strings.set(key, expiresAtMs === undefined ? { value } : { value, expiresAtMs });
  };
  return { strings, hashes: new Map(), sets: new Map(), live, put };
};

const keyCommands = ({ strings, hashes, sets, live, put }: RedisKeyspace): Pick<InMemoryRedisPort, "get" | "set" | "del" | "scan"> => ({
  get: async (key) => ok(live(key) ?? null),
  set: async (key, value, opts) => {
    put(key, value, opts);
    return ok("OK");
  },
  del: async (key, ...more) => {
    const removed = [key, ...more].filter((k) => {
      const had = live(k) !== undefined || hashes.has(k) || sets.has(k);
      strings.delete(k);
      hashes.delete(k);
      sets.delete(k);
      return had;
    });
    return ok(removed.length);
  },
  scan: async (pattern) => {
    const prefix = pattern.replace(/\*$/, "");
    return ok({ cursor: "0", keys: [...strings.keys()].filter((k) => k.startsWith(prefix) && live(k) !== undefined) });
  },
});

const setCommands = ({ sets }: RedisKeyspace): Pick<InMemoryRedisPort, "sAdd" | "sRem" | "sMembers"> => ({
  sAdd: async (key, member) => {
    const set = sets.get(key) ?? new Set<string>();
    const added = set.has(member) ? 0 : 1;
    set.add(member);
    sets.set(key, set);
    return ok(added);
  },
  sRem: async (key, member) => ok(sets.get(key)?.delete(member) === true ? 1 : 0),
  sMembers: async (key) => ok([...(sets.get(key) ?? [])]),
});

type GuardedWrite =
  | "setNx"
  | "compareAndDelete"
  | "compareAndExpire"
  | "setIfValue"
  | "setAllIfValues"
  | "setNxIfPresent";

const guardedWriteCommands = ({ strings, live, put }: RedisKeyspace): Pick<InMemoryRedisPort, GuardedWrite> => ({
  setNx: async (key, value, opts) => {
    if (live(key) !== undefined) return ok(false);
    put(key, value, opts);
    return ok(true);
  },
  compareAndDelete: async (key, expected) => {
    if (live(key) !== expected) return ok(false);
    strings.delete(key);
    return ok(true);
  },
  compareAndExpire: async (key, expected, expiresInSec) => {
    if (live(key) !== expected) return ok(false);
    put(key, expected, { expiresInSec });
    return ok(true);
  },
  setIfValue: async (guardKey, expected, key, value, opts) => {
    if (live(guardKey) !== expected) return ok(false);
    put(key, value, opts);
    return ok(true);
  },
  // One transaction: every write lands, each with its own expiry, or none.
  setAllIfValues: async (guards: readonly RedisValueGuard[], writes) => {
    if (!guards.every((guard) => live(guard.key) === guard.expectedValue)) return ok(false);
    for (const write of writes) put(write.key, write.value, write.opts);
    return ok(true);
  },
  setNxIfPresent: async (guardKey, key, value, opts) => {
    if (live(guardKey) === undefined) return ok("not-present" as const);
    if (live(key) !== undefined) return ok("exists" as const);
    put(key, value, opts);
    return ok("created" as const);
  },
});

const hashCommands = ({ hashes }: RedisKeyspace): Pick<InMemoryRedisPort, "hGetAll" | "hSet"> => {
  /** The live hash at `key`; an expired one is evicted, as Redis deletes it, so a later write starts empty. */
  const liveHash = (key: string): StoredHash | undefined => {
    const hash = hashes.get(key);
    if (hash?.expiresAtMs !== undefined && hash.expiresAtMs <= Date.now()) {
      hashes.delete(key);
      return undefined;
    }
    return hash;
  };
  return {
    hGetAll: async (key) => {
      const hash = liveHash(key);
      return ok(hash === undefined ? {} : Object.fromEntries(hash.fields));
    },
    hSet: async (key, field, value, opts) => {
      const hash = liveHash(key) ?? { fields: new Map<string, string>() };
      hash.fields.set(field, value);
      const expiresAtMs = expiryOf(opts);
      if (expiresAtMs !== undefined) hash.expiresAtMs = expiresAtMs;
      hashes.set(key, hash);
      return ok(undefined);
    },
  };
};

export const createInMemoryRedis = (): InMemoryRedis => {
  const keyspace = createRedisKeyspace();
  const { strings, live } = keyspace;
  return {
    redis: { ...keyCommands(keyspace), ...setCommands(keyspace), ...guardedWriteCommands(keyspace), ...hashCommands(keyspace) },
    entries: (prefix = "") =>
      [...strings.keys()]
        .filter((key) => key.startsWith(prefix))
        .flatMap((key) => {
          const value = live(key);
          return value === undefined ? [] : [{ key, value }];
        }),
    // Redis's TTL rounds the remaining milliseconds to the nearest second, so a
    // TTL read a few wall-clock milliseconds after its write answers what was set.
    ttlSecOf: (key) => {
      const stored = live(key) === undefined ? undefined : strings.get(key);
      return stored?.expiresAtMs === undefined ? undefined : Math.round((stored.expiresAtMs - Date.now()) / 1000);
    },
  };
};

// ── Storage: an observed Redis edge ──────────────────────────────────────────

/** One recorded call through a fake's port: its method name and arguments, as passed. */
export type RecordedCall<M extends string = string, A extends readonly unknown[] = readonly unknown[]> = {
  readonly method: M;
  readonly args: A;
};

/** One call through an observed Redis: any of the port's methods, its arguments as passed. */
export type RedisCall = RecordedCall;

/**
 * Runs around every call through an observed Redis: `proceed` makes the call
 * on the inner port and resolves to its result, which the interceptor returns
 * (or a fault acts on the inner port before or after it).
 */
export type RedisInterceptor = (call: RedisCall, proceed: () => Promise<unknown>) => Promise<unknown>;

/**
 * `inner` behind an interceptor: every method call goes through the interceptor,
 * in call order, with the inner port's own result; every other member is the
 * inner port's. One seam for each acceptance file's call log or one-shot fault.
 */
export const observeRedis = <R extends RedisPort & HitlRedisPort>(inner: R, intercept: RedisInterceptor): R =>
  new Proxy(inner, {
    get: (target, property, receiver) => {
      const member: unknown = Reflect.get(target, property, receiver);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) =>
        intercept({ method: String(property), args }, async () => Reflect.apply(member, target, args) as unknown);
    },
  });

/** A fault armed for one target and spent by the first call it matches. */
export type OneShotFault<T> = {
  readonly arm: (target: T) => void;
  /** The armed target when `matches` holds for it, which disarms the fault; undefined otherwise. */
  readonly fire: (matches: (target: T) => boolean) => T | undefined;
};

export const oneShotFault = <T>(): OneShotFault<T> => {
  let armed: { readonly target: T } | undefined;
  return {
    arm: (target) => {
      armed = { target };
    },
    fire: (matches) => {
      if (armed === undefined || !matches(armed.target)) return undefined;
      const { target } = armed;
      armed = undefined;
      return target;
    },
  };
};
