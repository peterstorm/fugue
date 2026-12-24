/**
 * Unit tests for the SHARED ioredis connectivity adapter (`adapters/redis-connectivity.ts`).
 *
 * The adapter dials a real Redis, so its behavioral invariants were previously
 * pinned ONLY by the `REDIS_URL`-gated integration suites (which CI may skip).
 * These tests inject a FAKE client through the `RedisClientFactory` seam — no live
 * server, runs everywhere — and lock the three subtle, comment-documented invariants
 * that now live in this one place:
 *   - the `status === "wait"` connect guard (connect ONCE, never flap afterwards),
 *   - the per-tenant ACL credential OVERRIDE (scoped userinfo replaces URL admin auth),
 *   - the ATOMIC `SET … EX … NX` acquire for `setNx` with a TTL (vs bare `setnx`),
 * plus the typed-`Result` error wrapping every method does, and init failure.
 */

import { afterAll, beforeAll, describe, it, expect, expectTypeOf } from "bun:test";
import {
  createIoredisRedisPort,
  createRedisConnectivity,
  disconnectRedisQuietly,
  quitOrDrop,
  REDIS_COMMAND_TIMEOUT_MS,
  type RedisClientFactory,
} from "../redis-connectivity.js";
import {
  compositeNodeKey,
  dagId,
  isOk,
  isErr,
  makeSpend,
  mapIndex,
  microUsd,
  nodeId as makeNodeId,
  runId as makeRunId,
  unpricedModels,
} from "@fuguejs/framework";
import {
  asCheckpointerRedisPort,
  createNamespacedCheckpointer,
} from "../redis-checkpointer.js";
import {
  buildCheckpointMetaKey,
  buildCheckpointNodesKey,
} from "../../domain/cache-keys.js";
import { tenantId } from "../../domain/tenant.js";

/** The canonical constructor is a smart one; a fixture proves the literal once. */
const mkTenant = (id: string) => {
  const parsed = tenantId(id);
  if (!parsed.ok) throw new Error(`bad tenant ${id}`);
  return parsed.value;
};
import type { LogPort, RedisGuardedWrite, RedisPort, RedisSpendAppend, RedisValueGuard } from "../../ports.js";
import type { Redis as IoRedis } from "ioredis";
import { unpricedModelHashField } from "../../domain/spend-record.js";

// ── Controllable fake ioredis client ─────────────────────────────────────────
// Only the methods the adapter drives are implemented. Cast to the ioredis type
// at the factory seam (the adapter calls exactly these and nothing else).

interface FakeOverrides {
  readonly initialStatus?: string;
  readonly setResult?: unknown;
  readonly setnxResult?: unknown;
  readonly getResult?: string | null;
  readonly execNullOnce?: boolean;
  /** EXEC answers null (a watched key moved) this many times before it runs; overrides execNullOnce. */
  readonly execNullTimes?: number;
  /** The competing writer behind each null EXEC: runs as the EXEC is aborted. */
  readonly onExecNull?: (fake: FakeRedis) => void;
  readonly execCommandError?: Error;
  readonly execCommandErrorAt?: number;
  readonly throwOn?: readonly string[];
  readonly thrownValue?: unknown;
}

class FakeRedis {
  status: string;
  connectCalls = 0;
  readonly calls: Array<{ readonly m: string; readonly args: readonly unknown[] }> = [];
  private readonly throwOn: Set<string>;
  private readonly o: FakeOverrides;
  private readonly values = new Map<string, string>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private execNullRemaining: number;

  constructor(o: FakeOverrides = {}) {
    this.status = o.initialStatus ?? "wait";
    this.throwOn = new Set(o.throwOn ?? []);
    this.o = o;
    this.execNullRemaining = o.execNullTimes ?? (o.execNullOnce ? 1 : 0);
  }

  private rec(m: string, args: readonly unknown[]): void {
    this.calls.push({ m, args });
    if (this.throwOn.has(m)) {
      throw "thrownValue" in this.o ? this.o.thrownValue : new Error(`${m} boom`);
    }
  }

  /**
   * Registered `error` listeners. `Redis` is an EventEmitter and Node THROWS an
   * `error` event that has none, so "was a listener attached" is the whole
   * property — recorded here so a test can both assert it and fire the event.
   */
  readonly errorListeners: Array<(error: unknown) => void> = [];
  /**
   * How many COMMANDS had been issued when the listener registered. Recorded
   * instead of pushing `on` into `calls`, which every other test in this file
   * asserts on exactly — a listener registration is not a Redis command and
   * must not read as one.
   */
  errorListenerAttachedAfterCommands = -1;
  on(event: string, listener: (error: unknown) => void): this {
    if (event === "error") {
      this.errorListeners.push(listener);
      this.errorListenerAttachedAfterCommands = this.calls.length;
    }
    return this;
  }
  /** Emit as Node would: with no listener registered, the event THROWS. */
  emitError(error: unknown): void {
    if (this.errorListeners.length === 0) throw error;
    for (const listener of this.errorListeners) listener(error);
  }
  async connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.throwOn.has("connect")) throw new Error("connect boom");
    this.status = "ready";
  }
  async ping(): Promise<string> {
    this.rec("ping", []);
    return "PONG";
  }
  seed(key: string, value: string): void { this.values.set(key, value); }
  seedHash(key: string, values: Readonly<Record<string, string>>): void {
    this.hashes.set(key, new Map(Object.entries(values)));
  }
  async get(key: string): Promise<string | null> {
    this.rec("get", [key]);
    return "getResult" in this.o ? this.o.getResult ?? null : this.values.get(key) ?? null;
  }
  async set(...args: unknown[]): Promise<unknown> {
    this.rec("set", args);
    // `null` is a MEANINGFUL SET-NX result (key already exists), so distinguish
    // "no override" from "override is null" — `??` would coalesce null to "OK".
    return "setResult" in this.o ? this.o.setResult : "OK";
  }
  async setnx(...args: unknown[]): Promise<unknown> {
    this.rec("setnx", args);
    return "setnxResult" in this.o ? this.o.setnxResult : 1;
  }
  async watch(...keys: string[]): Promise<string> {
    this.rec("watch", keys);
    return "OK";
  }
  async unwatch(): Promise<string> {
    this.rec("unwatch", []);
    return "OK";
  }
  multi() {
    this.rec("multi", []);
    const operations: Array<
      | { readonly kind: "delete"; readonly key: string }
      | { readonly kind: "expire"; readonly key: string }
      | { readonly kind: "hash-increment" }
      | { readonly kind: "hash-set"; readonly key: string; readonly field: string; readonly value: string }
      | { readonly kind: "set"; readonly key: string; readonly value: string; readonly onlyIfAbsent: boolean }
    > = [];
    const chain = {
      del: (key: string) => {
        this.rec("multi.del", [key]);
        operations.push({ kind: "delete", key });
        return chain;
      },
      expire: (key: string, seconds: number) => {
        this.rec("multi.expire", [key, seconds]);
        operations.push({ kind: "expire", key });
        return chain;
      },
      hset: (key: string, field: string, value: string | number) => {
        this.rec("multi.hset", [key, field, value]);
        operations.push({ kind: "hash-set", key, field, value: String(value) });
        return chain;
      },
      hincrby: (key: string, field: string, by: number) => {
        this.rec("multi.hincrby", [key, field, by]);
        operations.push({ kind: "hash-increment" });
        return chain;
      },
      set: (key: string, value: string, ...args: unknown[]) => {
        this.rec("multi.set", [key, value, ...args]);
        operations.push({ kind: "set", key, value, onlyIfAbsent: args.includes("NX") });
        return chain;
      },
      exec: async () => {
        this.rec("multi.exec", []);
        if (this.execNullRemaining > 0) {
          this.execNullRemaining -= 1;
          this.o.onExecNull?.(this);
          return null;
        }
        return operations.map((operation, index): [Error | null, unknown] => {
          if (
            this.o.execCommandError !== undefined &&
            index === (this.o.execCommandErrorAt ?? 0)
          ) {
            return [this.o.execCommandError, null];
          }
          if (operation.kind === "delete") {
            return [null, this.values.delete(operation.key) ? 1 : 0];
          }
          if (operation.kind === "expire") {
            return [null, this.values.has(operation.key) ? 1 : 0];
          }
          if (operation.kind === "hash-set") {
            const hash = this.hashes.get(operation.key) ?? new Map<string, string>();
            hash.set(operation.field, operation.value);
            this.hashes.set(operation.key, hash);
            return [null, 1];
          }
          if (operation.kind === "hash-increment") return [null, 7];
          if (operation.onlyIfAbsent && this.values.has(operation.key)) {
            return [null, null];
          }
          this.values.set(operation.key, operation.value);
          return [null, "OK"];
        });
      },
    };
    return chain;
  }
  async del(...keys: string[]): Promise<number> {
    this.rec("del", keys);
    return keys.length;
  }
  async scan(...args: unknown[]): Promise<[string, string[]]> {
    this.rec("scan", args);
    return ["0", ["k1"]];
  }
  async sadd(...args: unknown[]): Promise<number> {
    this.rec("sadd", args);
    return 1;
  }
  async srem(...args: unknown[]): Promise<number> {
    this.rec("srem", args);
    return 1;
  }
  async smembers(key: string): Promise<string[]> {
    this.rec("smembers", [key]);
    return ["a", "b"];
  }
  /**
   * The BARE HSET. Its absence from this fake is precisely why the untested
   * `hSet` branch went unnoticed: only `multi.hset` existed, so nothing could
   * observe an adapter issuing a bare one.
   */
  async hset(key: string, field: string, value: string | number): Promise<number> {
    this.rec("hset", [key, field, value]);
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    const created = hash.has(field) ? 0 : 1;
    hash.set(field, String(value));
    this.hashes.set(key, hash);
    return created;
  }
  async hget(key: string, field: string): Promise<string | null> {
    this.rec("hget", [key, field]);
    return this.hashes.get(key)?.get(field) ?? null;
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    this.rec("hgetall", [key]);
    const hash = this.hashes.get(key);
    return hash === undefined ? { tokens: "10", micros: "5" } : Object.fromEntries(hash);
  }
  async quit(): Promise<string> {
    this.rec("quit", []);
    return "OK";
  }
}

/** A factory over a given fake that records the URL and options the adapter passes. */
const factoryFor = (
  fake: FakeRedis,
): {
  readonly factory: RedisClientFactory;
  readonly url: () => string;
  readonly opts: () => Record<string, unknown>;
} => {
  let capturedUrl = "";
  let capturedOptions: Record<string, unknown> = {};
  return {
    factory: (url, options) => {
      capturedUrl = url;
      capturedOptions = options as unknown as Record<string, unknown>;
      return fake as unknown as IoRedis;
    },
    url: () => capturedUrl,
    opts: () => capturedOptions,
  };
};

const wire = async (
  fake: FakeRedis,
  acl?: { username: string; password: string },
  redisUrl = "redis://localhost:6379",
) => {
  const { factory, url, opts } = factoryFor(fake);
  const r = await createRedisConnectivity(redisUrl, acl, factory);
  if (!isOk(r)) throw new Error("expected createRedisConnectivity to succeed");
  return { bundle: r.value, url, opts };
};

// ── status === "wait" connect guard ──────────────────────────────────────────

describe("createRedisConnectivity — startup ping connect guard", () => {
  it("connects exactly ONCE: the first ping dials a 'wait' client, later pings do NOT reconnect", async () => {
    const fake = new FakeRedis({ initialStatus: "wait" });
    const { bundle } = await wire(fake);

    const first = await bundle.port.ping();
    expect(isOk(first)).toBe(true);
    expect(fake.connectCalls).toBe(1);
    expect(fake.status).toBe("ready"); // connect flipped it

    // Subsequent probes: ioredis owns reconnection once connected. Calling
    // connect() again would reject and flap the host to degraded — so the guard
    // must NOT call it.
    await bundle.port.ping();
    await bundle.port.ping();
    expect(fake.connectCalls).toBe(1);
    expect(fake.calls.filter((c) => c.m === "ping").length).toBe(3);
  });

  it("does NOT call connect when the client is already past 'wait'", async () => {
    const fake = new FakeRedis({ initialStatus: "ready" });
    const { bundle } = await wire(fake);
    await bundle.port.ping();
    expect(fake.connectCalls).toBe(0);
  });

  it("a failing ping yields Err(redis-unavailable) naming the PING operation", async () => {
    const fake = new FakeRedis({ initialStatus: "ready", throwOn: ["ping"] });
    const { bundle } = await wire(fake);
    const r = await bundle.port.ping();
    expect(isErr(r)).toBe(true);
    if (isErr(r)) {
      expect(r.error.kind).toBe("redis-unavailable");
      if (r.error.kind === "redis-unavailable") expect(r.error.operation).toMatch(/PING/i);
    }
  });
});

// ── ACL credential override ──────────────────────────────────────────────────

describe("createRedisConnectivity — per-tenant ACL credential override", () => {
  it("binds scoped userinfo into the URL with or without inherited admin userinfo", async () => {
    const adminUrls = [
      "redis://localhost:6379",
      "redis://default:admin-secret@localhost:6379/4?family=authenticated",
    ] as const;

    for (const adminUrl of adminUrls) {
      const fake = new FakeRedis();
      const { url, opts } = await wire(
        fake,
        { username: "fugue-tenant-acme", password: "scoped secret" },
        adminUrl,
      );
      const scopedUrl = new URL(url());
      expect(scopedUrl.username).toBe("fugue-tenant-acme");
      expect(scopedUrl.password).toBe("scoped%20secret");
      expect(scopedUrl.pathname).toBe(new URL(adminUrl).pathname);
      expect(scopedUrl.search).toBe(new URL(adminUrl).search);
      expect(url()).not.toContain("admin-secret");
      expect("username" in opts()).toBe(false);
      expect("password" in opts()).toBe(false);
      expect(opts().lazyConnect).toBe(true);
      expect(opts().autoResendUnfulfilledCommands).toBe(false);
      expect(opts().enableReadyCheck).toBe(false);
    }
  });

  it("passes the original URL and no credential options when no ACL credential is supplied", async () => {
    const fake = new FakeRedis();
    const adminUrl = "redis://default:admin-secret@localhost:6379";
    const { url, opts } = await wire(fake, undefined, adminUrl);
    expect(url()).toBe(adminUrl);
    expect("username" in opts()).toBe(false);
    expect("password" in opts()).toBe(false);
    expect("enableReadyCheck" in opts()).toBe(false);
    expect(opts().commandTimeout).toBe(REDIS_COMMAND_TIMEOUT_MS);
  });
});

// ── Atomic setNx-with-TTL ─────────────────────────────────────────────────────

describe("createRedisConnectivity — setNx atomicity", () => {
  it("with a TTL uses an ATOMIC SET … EX … NX (never a bare setnx + separate expire)", async () => {
    const fake = new FakeRedis({ setResult: "OK" });
    const { bundle } = await wire(fake);
    const r = await bundle.redis.setNx("fugue:acme:lock", "1", { expiresInSec: 30 });
    expect(isOk(r)).toBe(true);
    if (isOk(r)) expect(r.value).toBe(true);
    const setCall = fake.calls.find((c) => c.m === "set");
    expect(setCall?.args).toEqual(["fugue:acme:lock", "1", "EX", 30, "NX"]);
    expect(fake.calls.some((c) => c.m === "setnx")).toBe(false);
  });

  it("with a TTL returns Ok(false) when the key already exists (SET NX returns null)", async () => {
    const fake = new FakeRedis({ setResult: null });
    const { bundle } = await wire(fake);
    const r = await bundle.redis.setNx("k", "v", { expiresInSec: 10 });
    expect(isOk(r)).toBe(true);
    if (isOk(r)) expect(r.value).toBe(false);
  });

  it("without a TTL uses bare setnx (1 → acquired, 0 → not)", async () => {
    const acquired = new FakeRedis({ setnxResult: 1 });
    const ra = await (await wire(acquired)).bundle.redis.setNx("k", "v");
    expect(isOk(ra) && ra.value).toBe(true);

    const taken = new FakeRedis({ setnxResult: 0 });
    const rt = await (await wire(taken)).bundle.redis.setNx("k", "v");
    expect(isOk(rt) && rt.value).toBe(false);
  });
});

// ── set with TTL + error wrapping + teardown ─────────────────────────────────

describe("createRedisConnectivity — data port", () => {
  /** The fenced re-authorization's batch: the record at its retention and the custody at its own, shorter TTL. */
  const RECORD_AND_CUSTODY = [
    { key: "record", value: "reauthorized", opts: { expiresInSec: 604_800 } },
    { key: "custody", value: "sealed", opts: { expiresInSec: 3_600 } },
  ] as const;

  it("set with expiresInSec issues SET … EX", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);
    await bundle.redis.set("k", "v", { expiresInSec: 60 });
    const setCall = fake.calls.find((c) => c.m === "set");
    expect(setCall?.args).toEqual(["k", "v", "EX", 60]);
  });

  it("del submits every key in one Redis command", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);

    const result = await bundle.redis.del("pending", "decision");

    expect(isOk(result) && result.value).toBe(2);
    expect(fake.calls.find((call) => call.m === "del")?.args).toEqual(["pending", "decision"]);
  });

  it("get returns the value on success and Err(redis-unavailable) on a thrown client error", async () => {
    const okFake = new FakeRedis({ getResult: "hello" });
    const okR = await (await wire(okFake)).bundle.redis.get("k");
    expect(isOk(okR) && okR.value).toBe("hello");

    const errFake = new FakeRedis({ throwOn: ["get"] });
    const errR = await (await wire(errFake)).bundle.redis.get("k");
    expect(isErr(errR)).toBe(true);
    if (isErr(errR) && errR.error.kind === "redis-unavailable") {
      expect(errR.error.operation).toMatch(/GET k/);
    }
  });

  it("compareAndDelete uses WATCH/MULTI/EXEC and deletes only the matching owner", async () => {
    const matching = new FakeRedis();
    matching.seed("lease", "owner-a");
    const deleted = await (await wire(matching)).bundle.redis.compareAndDelete("lease", "owner-a");
    expect(isOk(deleted) && deleted.value).toBe(true);
    expect(matching.calls.map((c) => c.m)).toEqual(["watch", "get", "multi", "multi.del", "multi.exec"]);

    const successor = new FakeRedis();
    successor.seed("lease", "owner-b");
    const preserved = await (await wire(successor)).bundle.redis.compareAndDelete("lease", "owner-a");
    expect(isOk(preserved) && preserved.value).toBe(false);
    expect(successor.calls.map((c) => c.m)).toEqual(["watch", "get", "unwatch"]);
    expect(await successor.get("lease")).toBe("owner-b");
  });

  it("returns a WATCH conflict as Ok(false)", async () => {
    const conflicted = new FakeRedis({ execNullOnce: true });
    conflicted.seed("lease", "owner-a");

    const result = await (await wire(conflicted)).bundle.redis.compareAndDelete("lease", "owner-a");

    expect(isOk(result) && result.value).toBe(false);
    expect(conflicted.calls.map((call) => call.m)).toEqual([
      "watch", "get", "multi", "multi.del", "multi.exec",
    ]);
  });

  it("converts queued command errors to Err and clears the connection watch", async () => {
    const fake = new FakeRedis({ execCommandError: new Error("queued command failed") });
    fake.seed("lease", "owner-a");

    const result = await (await wire(fake)).bundle.redis.compareAndDelete("lease", "owner-a");

    expect(isErr(result)).toBe(true);
    expect(fake.calls.map((call) => call.m)).toEqual([
      "watch", "get", "multi", "multi.del", "multi.exec", "unwatch",
    ]);
  });

  it("surfaces primary + UNWATCH cleanup failures and poisons later WATCH transactions", async () => {
    const fake = new FakeRedis({ throwOn: ["get", "unwatch"] });
    const { bundle } = await wire(fake);

    const first = await bundle.redis.compareAndDelete("lease", "owner-a");
    const callsAfterFailure = [...fake.calls];
    const second = await bundle.redis.compareAndDelete("another-lease", "owner-b");

    expect(isErr(first)).toBe(true);
    if (isErr(first) && first.error.kind === "redis-unavailable") {
      expect(first.error.operation).toContain("primary failure: get boom");
      expect(first.error.operation).toContain("UNWATCH cleanup failure: unwatch boom");
      expect(first.error.operation).toContain("optimistic transactions disabled");
    }
    expect(second).toEqual(first);
    expect(fake.calls).toEqual(callsAfterFailure);
    expect(fake.calls.map((call) => call.m)).toEqual(["watch", "get", "unwatch"]);
  });

  it("serializes optimistic transactions on the shared command connection", async () => {
    const fake = new FakeRedis();
    fake.seed("lease-a", "owner-a");
    fake.seed("lease-b", "owner-b");
    let releaseFirstWatch!: () => void;
    const firstWatchBlocked = new Promise<void>((resolve) => { releaseFirstWatch = resolve; });
    const originalWatch = fake.watch.bind(fake);
    let first = true;
    fake.watch = async (key: string) => {
      const result = await originalWatch(key);
      if (first) {
        first = false;
        await firstWatchBlocked;
      }
      return result;
    };
    const { bundle } = await wire(fake);

    const firstResult = bundle.redis.compareAndDelete("lease-a", "owner-a");
    const secondResult = bundle.redis.compareAndDelete("lease-b", "owner-b");
    await Bun.sleep(0);
    expect(fake.calls.filter((call) => call.m === "watch")).toHaveLength(1);

    releaseFirstWatch();
    const results = await Promise.all([firstResult, secondResult]);
    expect(results.every((result) => isOk(result) && result.value)).toBe(true);
    expect(fake.calls.filter((call) => call.m === "watch")).toHaveLength(2);
  });

  it("setIfValue atomically fences a target write with the matching owner token", async () => {
    const matching = new FakeRedis();
    matching.seed("lease", "owner-a");
    const written = await (await wire(matching)).bundle.redis.setIfValue?.(
      "lease", "owner-a", "checkpoint", "next", { expiresInSec: 60 },
    );
    expect(written && isOk(written) && written.value).toBe(true);
    expect(await matching.get("checkpoint")).toBe("next");
    expect(matching.calls.some((c) => c.m === "multi.set")).toBe(true);

    const renewedDuringWrite = new FakeRedis({ execNullOnce: true });
    renewedDuringWrite.seed("lease", "owner-a");
    const retried = await (await wire(renewedDuringWrite)).bundle.redis.setIfValue?.(
      "lease", "owner-a", "checkpoint", "after-renewal", { expiresInSec: 60 },
    );
    expect(retried && isOk(retried) && retried.value).toBe(true);
    expect(renewedDuringWrite.calls.filter((c) => c.m === "multi.exec")).toHaveLength(2);

    const successor = new FakeRedis();
    successor.seed("lease", "owner-b");
    const rejected = await (await wire(successor)).bundle.redis.setIfValue?.(
      "lease", "owner-a", "checkpoint", "stale", { expiresInSec: 60 },
    );
    expect(rejected && isOk(rejected) && rejected.value).toBe(false);
    expect(await successor.get("checkpoint")).toBeNull();
    expect(successor.calls.some((c) => c.m === "multi.set")).toBe(false);
  });

  it("setAllIfValues requires every guard and supports millisecond execution-fence expiry (the fenced checkpoint write)", async () => {
    const matching = new FakeRedis();
    matching.seed("lease", "owner-a");
    matching.seed("execution", "generation-1");
    const written = await (await wire(matching)).bundle.redis.setAllIfValues?.(
      [
        { key: "lease", expectedValue: "owner-a" },
        { key: "execution", expectedValue: "generation-1" },
      ],
      [{ key: "checkpoint", value: "next", opts: { expiresInMs: 5 } }],
    );

    expect(written && isOk(written) && written.value).toBe(true);
    expect(matching.calls.find((call) => call.m === "watch")?.args).toEqual(["lease", "execution"]);
    expect(matching.calls.find((call) => call.m === "multi.set")?.args).toEqual([
      "checkpoint", "next", "PX", 5,
    ]);

    const expired = new FakeRedis();
    expired.seed("lease", "owner-a");
    const rejected = await (await wire(expired)).bundle.redis.setAllIfValues?.(
      [
        { key: "lease", expectedValue: "owner-a" },
        { key: "execution", expectedValue: "generation-1" },
      ],
      [{ key: "checkpoint", value: "late", opts: { expiresInSec: 60 } }],
    );
    expect(rejected && isOk(rejected) && rejected.value).toBe(false);
    expect(expired.calls.some((call) => call.m === "multi")).toBe(false);
  });

  it("setAllIfValues stages a persistent write as a plain SET, beside an expiring one (the token store's records never expire)", async () => {
    const matching = new FakeRedis();
    matching.seed("team", "old record");
    const written = await (await wire(matching)).bundle.redis.setAllIfValues?.(
      [{ key: "team", expectedValue: "old record" }],
      [
        { key: "team", value: "moved record", opts: { persist: true } },
        { key: "token", value: "grant", opts: { expiresInSec: 60 } },
      ],
    );

    expect(written && isOk(written) && written.value).toBe(true);
    expect(matching.calls.filter((call) => call.m === "multi.set").map((call) => call.args)).toEqual([
      ["team", "moved record"],
      ["token", "grant", "EX", 60],
    ]);
    expect(await matching.get("team")).toBe("moved record");
  });

  it("setAllIfValues stages every write, each with its own expiry, in one MULTI under the guards, or none", async () => {
    const matching = new FakeRedis();
    matching.seed("record", "awaiting");
    const written = await (await wire(matching)).bundle.redis.setAllIfValues?.([{ key: "record", expectedValue: "awaiting" }], RECORD_AND_CUSTODY);

    expect(written && isOk(written) && written.value).toBe(true);
    expect(await matching.get("record")).toBe("reauthorized");
    expect(await matching.get("custody")).toBe("sealed");
    expect(matching.calls.find((call) => call.m === "watch")?.args).toEqual(["record"]);
    expect(matching.calls.filter((call) => call.m === "multi")).toHaveLength(1);
    expect(matching.calls.filter((call) => call.m === "multi.set").map((call) => call.args)).toEqual([
      ["record", "reauthorized", "EX", 604_800],
      ["custody", "sealed", "EX", 3_600],
    ]);

    // A record changed since its read: nothing staged, nothing written.
    const changed = new FakeRedis();
    changed.seed("record", "a concurrent winner's bytes");
    const refused = await (await wire(changed)).bundle.redis.setAllIfValues?.([{ key: "record", expectedValue: "awaiting" }], RECORD_AND_CUSTODY);
    expect(refused && isOk(refused) && refused.value).toBe(false);
    expect(changed.calls.some((call) => call.m === "multi")).toBe(false);
    expect(await changed.get("custody")).toBeNull();

    // An evicted record fails the same guard.
    const evicted = new FakeRedis();
    const gone = await (await wire(evicted)).bundle.redis.setAllIfValues?.([{ key: "record", expectedValue: "awaiting" }], RECORD_AND_CUSTODY);
    expect(gone && isOk(gone) && gone.value).toBe(false);
    expect(await evicted.get("custody")).toBeNull();

    // A key touched between WATCH and EXEC: the transaction is retried, never half-applied.
    const raced = new FakeRedis({ execNullOnce: true });
    raced.seed("record", "awaiting");
    const retried = await (await wire(raced)).bundle.redis.setAllIfValues?.([{ key: "record", expectedValue: "awaiting" }], RECORD_AND_CUSTODY);
    expect(retried && isOk(retried) && retried.value).toBe(true);
    expect(raced.calls.filter((call) => call.m === "multi.exec")).toHaveLength(2);
  });

  it("setAllIfValues under repeated WATCH conflicts re-watches and re-reads every guard per attempt, then writes every key exactly once", async () => {
    const contended = new FakeRedis({ execNullTimes: 5 });
    contended.seed("record", "awaiting");
    const result = await (await wire(contended)).bundle.redis.setAllIfValues?.([{ key: "record", expectedValue: "awaiting" }], RECORD_AND_CUSTODY);

    expect(result && isOk(result) && result.value).toBe(true);
    expect(contended.calls.filter((call) => call.m === "multi.exec")).toHaveLength(6);
    expect(contended.calls.filter((call) => call.m === "watch")).toHaveLength(6);
    expect(contended.calls.filter((call) => call.m === "get").map((call) => call.args)).toEqual(Array.from({ length: 6 }, () => ["record"]));
    expect(await contended.get("record")).toBe("reauthorized");
    expect(await contended.get("custody")).toBe("sealed");
  });

  it("setAllIfValues whose conflicting writer moved the guard refuses on the retry: false, and no write of the batch lands", async () => {
    const winner = new FakeRedis({ execNullTimes: 1, onExecNull: (fake) => fake.seed("record", "a concurrent winner's bytes") });
    winner.seed("record", "awaiting");
    const result = await (await wire(winner)).bundle.redis.setAllIfValues?.([{ key: "record", expectedValue: "awaiting" }], RECORD_AND_CUSTODY);

    expect(result && isOk(result) && result.value).toBe(false);
    expect(winner.calls.filter((call) => call.m === "multi.exec")).toHaveLength(1);
    expect(winner.calls.filter((call) => call.m === "unwatch")).toHaveLength(1);
    expect(await winner.get("record")).toBe("a concurrent winner's bytes");
    expect(await winner.get("custody")).toBeNull();
  });

  it("setAllIfValues takes no empty guard or write list: a WATCH of no key and a commit of no write are unrepresentable", () => {
    type SetAllIfValues = NonNullable<RedisPort["setAllIfValues"]>;
    expectTypeOf<readonly []>().not.toExtend<Parameters<SetAllIfValues>[0]>();
    expectTypeOf<readonly []>().not.toExtend<Parameters<SetAllIfValues>[1]>();
    expectTypeOf<readonly [RedisValueGuard]>().toExtend<Parameters<SetAllIfValues>[0]>();
    expectTypeOf<readonly [RedisGuardedWrite]>().toExtend<Parameters<SetAllIfValues>[1]>();
  });

  it("setAllIfValues answers a client failure as Err(redis-unavailable), never a rejection", async () => {
    const fake = new FakeRedis({ throwOn: ["watch"] });
    const result = await (await wire(fake)).bundle.redis.setAllIfValues?.(
      [{ key: "record", expectedValue: "awaiting" }],
      [{ key: "custody", value: "sealed", opts: { expiresInSec: 60 } }],
    );
    if (result === undefined || !isErr(result)) throw new Error("expected setAllIfValues to answer Err");
    expect(result.error.kind).toBe("redis-unavailable");
    expect(result.error).toEqual({
      kind: "redis-unavailable",
      operation: expect.stringContaining("SET-ALL-IF-VALUES record -> custody"),
    });
  });

  it("setNxIfPresent distinguishes missing guards, creation, existing targets, and WATCH retries", async () => {
    const missing = new FakeRedis();
    const missingResult = await (await wire(missing)).bundle.redis.setNxIfPresent?.(
      "pending", "decision", "approve", { expiresInSec: 60 },
    );
    expect(missingResult && isOk(missingResult) && missingResult.value).toBe("not-present");
    expect(missing.calls.map((call) => call.m)).toEqual(["watch", "get", "unwatch"]);

    const created = new FakeRedis();
    created.seed("pending", "marker");
    const createdResult = await (await wire(created)).bundle.redis.setNxIfPresent?.(
      "pending", "decision", "approve", { expiresInSec: 60 },
    );
    expect(createdResult && isOk(createdResult) && createdResult.value).toBe("created");
    expect(await created.get("decision")).toBe("approve");
    expect(created.calls.find((call) => call.m === "multi.set")?.args).toEqual([
      "decision", "approve", "EX", 60, "NX",
    ]);

    const existing = new FakeRedis();
    existing.seed("pending", "marker");
    existing.seed("decision", "reject");
    const existingResult = await (await wire(existing)).bundle.redis.setNxIfPresent?.(
      "pending", "decision", "approve", { expiresInSec: 60 },
    );
    expect(existingResult && isOk(existingResult) && existingResult.value).toBe("exists");
    expect(await existing.get("decision")).toBe("reject");

    const conflicted = new FakeRedis({ execNullOnce: true });
    conflicted.seed("pending", "marker");
    const retried = await (await wire(conflicted)).bundle.redis.setNxIfPresent?.(
      "pending", "decision", "approve", { expiresInSec: 60 },
    );
    expect(retried && isOk(retried) && retried.value).toBe("created");
    expect(conflicted.calls.filter((call) => call.m === "multi.exec")).toHaveLength(2);
  });

  it("a revoked proxy thrown by the client stays inside redisErr's typed boundary", async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const fake = new FakeRedis({ throwOn: ["get"], thrownValue: revoked.proxy });

    const result = await (await wire(fake)).bundle.redis.get("hostile-key");

    expect(isErr(result)).toBe(true);
    if (isErr(result) && result.error.kind === "redis-unavailable") {
      expect(result.error.operation).toContain("GET hostile-key");
      expect(typeof result.error.operation).toBe("string");
    }
  });

  it("a throwing message accessor cannot escape redisErr", async () => {
    const hostile = Object.defineProperty({}, "message", {
      get: () => { throw new Error("message accessor failed"); },
    });
    const fake = new FakeRedis({ throwOn: ["ping"], thrownValue: hostile, initialStatus: "ready" });

    const result = await (await wire(fake)).bundle.port.ping();

    expect(isErr(result)).toBe(true);
    if (isErr(result) && result.error.kind === "redis-unavailable") {
      expect(result.error.operation).toContain("PING at startup");
      expect(typeof result.error.operation).toBe("string");
    }
  });

  it("sMembers wraps a thrown error as Err(redis-unavailable)", async () => {
    const fake = new FakeRedis({ throwOn: ["smembers"] });
    const r = await (await wire(fake)).bundle.redis.sMembers("k");
    expect(isErr(r)).toBe(true);
  });

  it("disconnect quits the client", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);
    await bundle.disconnect();
    expect(fake.calls.some((c) => c.m === "quit")).toBe(true);
  });

  it("drops the connection, and still rejects, when Redis does not answer QUIT", async () => {
    const calls: string[] = [];
    const client = (quit: () => Promise<"OK">) => ({ quit, disconnect: () => { calls.push("dropped"); } });
    await quitOrDrop(client(async () => "OK"));
    expect(calls).toEqual([]);
    await expect(quitOrDrop(client(async () => { throw new Error("Command timed out"); }))).rejects.toThrow("Command timed out");
    expect(calls).toEqual(["dropped"]);
    // What ioredis says when the socket went away first; it would otherwise reconnect.
    await quitOrDrop(client(async () => { throw new Error("Connection is closed."); }));
    expect(calls).toEqual(["dropped", "dropped"]);
  });

  it("quiet disconnect contains hostile cleanup failures and fallback logger throws", async () => {
    const originalConsoleError = console.error;
    console.error = () => { throw new Error("console unavailable"); };
    try {
      await expect(disconnectRedisQuietly((() => {
        throw Object.create(null);
      }) as () => Promise<void>)).resolves.toBeUndefined();
    } finally {
      console.error = originalConsoleError;
    }
  });
});

// ── Client construction failure ───────────────────────────────────────────────

describe("createRedisConnectivity — initialization failure", () => {
  it("a throwing client factory yields Err(redis-unavailable) naming initialization", async () => {
    const factory: RedisClientFactory = () => {
      throw new Error("cannot construct");
    };
    const r = await createRedisConnectivity("redis://localhost:6379", undefined, factory);
    expect(isErr(r)).toBe(true);
    if (isErr(r) && r.error.kind === "redis-unavailable") {
      expect(r.error.operation).toMatch(/initialization/i);
    }
  });
});

describe("createRedisConnectivity — spend-ledger capability", () => {
  const completeAppend: RedisSpendAppend = {
    key: "run:spend",
    delta: makeSpend({
      usage: "known",
      tokens: 10,
      calls: 1,
      usd: {
        kind: "unpriced",
        models: unpricedModels(["model-a", "model-z"])!,
        knownMicros: 7 as never,
      },
    }),
    ttlSec: 900,
  };

  it("hGetAll issues HGETALL and returns every field", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);
    const result = await bundle.redis.hGetAll?.("run:spend");
    expect(result !== undefined && isOk(result) && result.value).toEqual({ tokens: "10", micros: "5" });
    expect(fake.calls.find((call) => call.m === "hgetall")?.args).toEqual(["run:spend"]);
  });

  it("wraps a thrown hGetAll as Err(redis-unavailable)", async () => {
    const { bundle } = await wire(new FakeRedis({ throwOn: ["hgetall"] }));
    const result = await bundle.redis.hGetAll?.("k");
    expect(result !== undefined && isErr(result)).toBe(true);
  });

  it("atomically writes a checkpoint and refreshes spend retention", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);

    const result = await bundle.redis.commitCheckpointAndRetainSpend?.({
      checkpointKey: "run:node",
      checkpointValue: "checkpoint",
      spendKey: "run:spend",
      checkpointTtlSec: 300,
      spendTtlSec: 900,
    });

    expect(result !== undefined && isOk(result)).toBe(true);
    expect(fake.calls).toEqual([
      { m: "multi", args: [] },
      { m: "multi.set", args: ["run:node", "checkpoint", "EX", 300] },
      { m: "multi.expire", args: ["run:spend", 900] },
      { m: "multi.exec", args: [] },
    ]);
  });

  // WATCH state is per-CONNECTION, so once a prior transaction's own UNWATCH
  // cleanup has failed, every later transaction on this shared connection is
  // unreliable — not only the WATCH-issuing ones. The checkpoint/spend commit
  // shares that connection and must honour the same poison gate, failing fast
  // with the recorded diagnostic instead of issuing commands.
  it("refuses the atomic checkpoint once the shared connection's WATCH state is poisoned", async () => {
    const fake = new FakeRedis({ throwOn: ["get", "unwatch"] });
    const { bundle } = await wire(fake);

    const poisoning = await bundle.redis.compareAndDelete("lease", "owner-a");
    expect(isErr(poisoning)).toBe(true);
    const callsAfterPoisoning = [...fake.calls];

    const result = await bundle.redis.commitCheckpointAndRetainSpend?.({
      checkpointKey: "run:node",
      checkpointValue: "checkpoint",
      spendKey: "run:spend",
      checkpointTtlSec: 300,
      spendTtlSec: 900,
    });

    expect(result !== undefined && isErr(result)).toBe(true);
    if (result !== undefined && isErr(result) && result.error.kind === "redis-unavailable") {
      expect(result.error.operation).toContain("optimistic transactions disabled");
    }
    // Fails fast: no MULTI is issued on the poisoned connection.
    expect(fake.calls).toEqual(callsAfterPoisoning);
  });

  it("fails the atomic checkpoint when spend retention reports a command error", async () => {
    const fake = new FakeRedis({
      execCommandError: new Error("spend retention failed"),
      execCommandErrorAt: 1,
    });
    const { bundle } = await wire(fake);

    const result = await bundle.redis.commitCheckpointAndRetainSpend?.({
      checkpointKey: "run:node",
      checkpointValue: "checkpoint",
      spendKey: "run:spend",
      checkpointTtlSec: 300,
      spendTtlSec: 900,
    });

    expect(result !== undefined && isErr(result)).toBe(true);
  });

  it("atomically reads, saturates, and writes markers -> micros -> tokens -> calls -> expiry", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);

    const result = await bundle.redis.appendSpend?.(completeAppend);

    expect(result !== undefined && isOk(result)).toBe(true);
    expect(fake.calls).toEqual([
      { m: "watch", args: ["run:spend"] },
      { m: "hget", args: ["run:spend", "micros"] },
      { m: "hget", args: ["run:spend", "tokens"] },
      { m: "hget", args: ["run:spend", "calls"] },
      { m: "multi", args: [] },
      { m: "multi.hset", args: ["run:spend", unpricedModelHashField("model-a"), "1"] },
      { m: "multi.hset", args: ["run:spend", unpricedModelHashField("model-z"), "1"] },
      { m: "multi.hset", args: ["run:spend", "micros", 7] },
      { m: "multi.hset", args: ["run:spend", "tokens", 10] },
      { m: "multi.hset", args: ["run:spend", "calls", 1] },
      { m: "multi.expire", args: ["run:spend", 900] },
      { m: "multi.exec", args: [] },
    ]);
    expect(fake.calls.some((call) => ["hset", "hincrby", "expire"].includes(call.m))).toBe(false);
    expect(fake.calls.some((call) => call.m.toLowerCase().includes("eval"))).toBe(false);
  });

  it("omits zero numeric writes and expiry while retaining one optimistic transaction", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);

    const result = await bundle.redis.appendSpend?.({
      key: "run:spend",
      delta: makeSpend({
        usage: "known",
        tokens: 0,
        calls: 1,
        usd: { kind: "priced", micros: 0 as never },
      }),
    });

    expect(result !== undefined && isOk(result)).toBe(true);
    expect(fake.calls).toEqual([
      { m: "watch", args: ["run:spend"] },
      { m: "hget", args: ["run:spend", "micros"] },
      { m: "hget", args: ["run:spend", "tokens"] },
      { m: "hget", args: ["run:spend", "calls"] },
      { m: "multi", args: [] },
      { m: "multi.hset", args: ["run:spend", "calls", 1] },
      { m: "multi.exec", args: [] },
    ]);
  });

  // ── Corrupt hash field: append vs read (round-13 A11) ──────────────────────
  // The two paths classify the SAME corruption differently and deliberately:
  // an append cannot know whether it raced a concurrent writer, so it reports a
  // RETRYABLE `redis-unavailable`; a read is a settled observation of a
  // corrupt record and reports a non-retryable `internal-invariant-violated`.
  // Nothing seeded corruption ahead of an append, so neither was pinned and the
  // divergence could have been mistaken for a bug and "fixed" either way.

  it("classifies a corrupt field as retryable on append", async () => {
    for (const corrupt of ["not-a-number", "1.5", "-3", "", " 7", "0x10", "1e3"]) {
      const fake = new FakeRedis();
      fake.seedHash("run:spend", { micros: corrupt, tokens: "1", calls: "1" });
      const { bundle } = await wire(fake);

      const result = await bundle.redis.appendSpend?.({
        key: "run:spend",
        delta: makeSpend({
          usage: "known",
          tokens: 1,
          calls: 1,
          usd: { kind: "priced", micros: 1 as never },
        }),
      });

      expect(result !== undefined && isErr(result)).toBe(true);
      if (result !== undefined && isErr(result)) {
        expect(result.error.kind).toBe("redis-unavailable");
      }
    }
  });

  it("does not commit a partial transaction when it finds a corrupt field", async () => {
    // Fail-closed: a corrupt read must abort BEFORE any EXEC, or the append
    // would write some axes and abandon others, deepening the corruption.
    const fake = new FakeRedis();
    fake.seedHash("run:spend", { micros: "not-a-number", tokens: "1", calls: "1" });
    const { bundle } = await wire(fake);

    await bundle.redis.appendSpend?.({
      key: "run:spend",
      delta: makeSpend({
        usage: "known",
        tokens: 1,
        calls: 1,
        usd: { kind: "priced", micros: 1 as never },
      }),
    });

    expect(fake.calls.filter((call) => call.m === "multi.exec")).toHaveLength(0);
    expect(await fake.hgetall("run:spend")).toEqual({
      micros: "not-a-number",
      tokens: "1",
      calls: "1",
    });
  });

  it("saturates every cumulative axis at the safe-integer ceiling", async () => {
    const fake = new FakeRedis();
    const almostMax = String(Number.MAX_SAFE_INTEGER - 5);
    fake.seedHash("run:spend", {
      micros: almostMax,
      tokens: almostMax,
      calls: almostMax,
    });
    const { bundle } = await wire(fake);

    const result = await bundle.redis.appendSpend?.({
      key: "run:spend",
      delta: makeSpend({
        usage: "known",
        tokens: 10,
        calls: 10,
        usd: { kind: "priced", micros: 10 as never },
      }),
    });

    expect(result !== undefined && isOk(result)).toBe(true);
    expect(await fake.hgetall("run:spend")).toEqual({
      micros: String(Number.MAX_SAFE_INTEGER),
      tokens: String(Number.MAX_SAFE_INTEGER),
      calls: String(Number.MAX_SAFE_INTEGER),
    });
    expect(fake.calls.filter((call) => call.m === "multi.hset").map((call) => call.args))
      .toEqual([
        ["run:spend", "micros", Number.MAX_SAFE_INTEGER],
        ["run:spend", "tokens", Number.MAX_SAFE_INTEGER],
        ["run:spend", "calls", Number.MAX_SAFE_INTEGER],
      ]);
  });

  it("inspects every EXEC result and returns a typed failure from the final EXPIRE", async () => {
    const fake = new FakeRedis({
      execCommandError: new Error("second EXPIRE failed"),
      execCommandErrorAt: 5,
    });
    const { bundle } = await wire(fake);

    const result = await bundle.redis.appendSpend?.(completeAppend);

    expect(result !== undefined && isErr(result)).toBe(true);
    if (result !== undefined && isErr(result) && result.error.kind === "redis-unavailable") {
      expect(result.error.operation).toContain("second EXPIRE failed");
    }
  });

  it("retries definite WATCH conflicts but returns typed failures for thrown acknowledgements", async () => {
    const conflicted = new FakeRedis({ execNullOnce: true });
    const retried = await (await wire(conflicted)).bundle.redis.appendSpend?.(completeAppend);
    expect(retried !== undefined && isOk(retried)).toBe(true);
    expect(conflicted.calls.filter((call) => call.m === "multi.exec")).toHaveLength(2);

    const thrown = await (await wire(new FakeRedis({ throwOn: ["multi.exec"] }))).bundle.redis
      .appendSpend?.(completeAppend);
    expect(thrown !== undefined && isErr(thrown)).toBe(true);
    if (thrown !== undefined && isErr(thrown) && thrown.error.kind === "redis-unavailable") {
      expect(thrown.error.operation).toContain("SPEND-APPEND");
    }
  });
});

// ── Transaction serialization (no live Redis required) ──────────────────────
// The invariant that a checkpoint commit cannot interleave with an in-flight
// spend append is what stops a commit's EXEC from clearing the append's WATCH
// guard and silently undercounting spend. It was pinned ONLY by the REDIS_URL-
// gated suite below, so a bare `bun test` never exercised it. `serializeTransaction`
// is pure promise-chaining over the injected client, so a fake proves the
// ordering everywhere.
// ── The `error` listener (round-25 C1) ──────────────────────────────────────

describe("createRedisConnectivity — connection-error listener", () => {
  // `Redis` is an EventEmitter; Node's contract for an `error` event with NO
  // listener is to THROW it. Before this listener existed, a connection reset,
  // a failed reconnect, or an ACL disconnect did not degrade the host — it
  // killed the process. Nothing in packages/host/src attached one.
  it("attaches an error listener at construction, before any command can run", async () => {
    const fake = new FakeRedis();
    await wire(fake);

    expect(fake.errorListeners.length).toBe(1);
    // BEFORE any command: the initial dial is exactly where this fails, and an
    // attach that waited for the first command would miss that window.
    expect(fake.errorListenerAttachedAfterCommands).toBe(0);
  });

  it("reports a connection error instead of letting it escape as a crash", async () => {
    const fake = new FakeRedis();
    const captured: string[] = [];
    const { factory } = factoryFor(fake);
    const logger: LogPort = {
      info: () => {},
      warn: () => {},
      error: (msg, data) => { captured.push(`${msg} ${JSON.stringify(data)}`); },
    };
    const r = await createRedisConnectivity("redis://localhost:6379", undefined, factory, logger);
    if (!isOk(r)) throw new Error("expected createRedisConnectivity to succeed");

    // The fake throws when no error listener is registered, so this call not
    // throwing is the assertion.
    expect(() => fake.emitError(new Error("ECONNRESET"))).not.toThrow();
    expect(captured.length).toBe(1);
    expect(captured[0]).toContain("Redis client connection error");
    expect(captured[0]).toContain("ECONNRESET");
  });

  it("survives a THROWING logger — reporting must never become the failure", async () => {
    const fake = new FakeRedis();
    const { factory } = factoryFor(fake);
    const hostile: LogPort = {
      info: () => {},
      warn: () => {},
      error: () => { throw new Error("logger exploded"); },
    };
    const r = await createRedisConnectivity("redis://localhost:6379", undefined, factory, hostile);
    if (!isOk(r)) throw new Error("expected createRedisConnectivity to succeed");

    // A logger that throws inside an EventEmitter handler would re-raise the
    // very crash the listener exists to prevent. `logWithoutThrowing` falls
    // back to stderr instead.
    expect(() => fake.emitError(new Error("ECONNRESET"))).not.toThrow();
  });

  it("still reports when NO logger is wired, so the event is never silent", async () => {
    // The entrypoints pass no logger today; absent one the diagnostic goes to
    // stderr rather than nowhere. The property under test is that the listener
    // exists and swallows nothing.
    const fake = new FakeRedis();
    await wire(fake);
    expect(fake.errorListeners.length).toBe(1);
    expect(() => fake.emitError(new Error("ECONNRESET"))).not.toThrow();
  });
});

// ── hSet: the bare and transactional branches (round-25 C2) ─────────────────

describe("createIoredisRedisPort — hSet", () => {
  it("issues ONE bare HSET and no transaction when no TTL is asked for", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);

    const written = await bundle.redis.hSet!("h", "f", "v");
    expect(isOk(written)).toBe(true);
    expect(fake.calls.filter((c) => c.m === "hset").map((c) => c.args))
      .toEqual([["h", "f", "v"]]);
    // A MULTI here would be pure overhead for a write with no paired command.
    expect(fake.calls.some((c) => c.m === "multi")).toBe(false);
  });

  it("pairs HSET with EXPIRE in ONE transaction when a TTL is asked for", async () => {
    const fake = new FakeRedis();
    const { bundle } = await wire(fake);

    const written = await bundle.redis.hSet!("h", "f", "v", { expiresInSec: 900 });
    expect(isOk(written)).toBe(true);

    // The pairing is the whole point: a bare HSET followed by a SEPARATE
    // EXPIRE leaves the key immortal if the process dies in the gap — the
    // same hazard `setNx`'s atomic acquire exists to close. So assert BOTH
    // commands are queued, on the same key, inside one MULTI — and that no
    // bare HSET was issued alongside.
    expect(fake.calls.some((c) => c.m === "multi")).toBe(true);
    expect(fake.calls.filter((c) => c.m === "multi.hset").map((c) => c.args))
      .toEqual([["h", "f", "v"]]);
    expect(fake.calls.filter((c) => c.m === "multi.expire").map((c) => c.args))
      .toEqual([["h", 900]]);
    expect(fake.calls.some((c) => c.m === "hset")).toBe(false);
  });

  it("fails typed when a queued command inside the transaction errors", async () => {
    // `requireTransactionResults` is what turns a partially-applied EXEC into a
    // failure; without it a half-applied transaction reports success.
    const fake = new FakeRedis({
      execCommandError: new Error("OOM"),
      execCommandErrorAt: 1,
    });
    const { bundle } = await wire(fake);

    const written = await bundle.redis.hSet!("h", "f", "v", { expiresInSec: 900 });
    expect(isErr(written)).toBe(true);
  });

  it("wraps a throwing driver in a typed Result rather than rejecting", async () => {
    for (const [label, fake] of [
      ["bare", new FakeRedis({ throwOn: ["hset"] })],
      ["transactional", new FakeRedis({ throwOn: ["multi.hset"] })],
    ] as const) {
      const { bundle } = await wire(fake);
      const written = label === "bare"
        ? await bundle.redis.hSet!("h", "f", "v")
        : await bundle.redis.hSet!("h", "f", "v", { expiresInSec: 900 });
      expect(isErr(written)).toBe(true);
    }
  });
});

describe("createIoredisRedisPort — transaction serialization (fake client)", () => {
  it("holds a checkpoint commit behind an in-flight spend append", async () => {
    const calls: string[] = [];
    let releaseAppend: () => void = () => {};
    const appendReachedRead = Promise.withResolvers<void>();
    const appendMayProceed = new Promise<void>((resolve) => { releaseAppend = resolve; });

    const multi = () => {
      const queued: unknown[] = [];
      const chain = {
        hset: (...a: unknown[]) => { queued.push(a); return chain; },
        expire: (...a: unknown[]) => { queued.push(a); return chain; },
        set: (...a: unknown[]) => { queued.push(a); return chain; },
        exec: async () => queued.map(() => [null, "OK"] as const),
      };
      return chain;
    };

    const client = {
      watch: async () => { calls.push("append:watch"); return "OK"; },
      unwatch: async () => "OK",
      hget: async () => {
        // Park the append mid-transaction, after WATCH and before EXEC.
        appendReachedRead.resolve();
        await appendMayProceed;
        return null;
      },
      multi: () => { calls.push("multi"); return multi(); },
    } as unknown as IoRedis;

    const port = createIoredisRedisPort(client);

    const append = port.appendSpend!({
      key: "spend",
      delta: makeSpend({
        usage: "known",
        tokens: 1,
        calls: 1,
        usd: { kind: "priced", micros: microUsd(1) },
      }),
    } as RedisSpendAppend);

    await appendReachedRead.promise;

    let commitSettled = false;
    const commit = port.commitCheckpointAndRetainSpend!({
      checkpointKey: "ckpt",
      checkpointValue: "v",
      spendKey: "spend",
      checkpointTtlSec: 10,
      spendTtlSec: 10,
    }).then((r) => { commitSettled = true; return r; });

    // Give the commit every chance to jump the queue.
    await Promise.resolve();
    await Bun.sleep(5);
    expect(commitSettled).toBe(false);
    // The append has WATCHed but nothing has reached MULTI yet.
    expect(calls).toEqual(["append:watch"]);

    releaseAppend();
    expect(isOk(await append)).toBe(true);
    expect(isOk(await commit)).toBe(true);
    // The append's MULTI ran to completion before the commit's.
    expect(calls).toEqual(["append:watch", "multi", "multi"]);
  });
});

const liveRedisUrl = process.env.REDIS_URL;

describe.skipIf(liveRedisUrl === undefined)(
  "createIoredisRedisPort — real Redis spend transactions",
  () => {
    let bundle: Extract<
      Awaited<ReturnType<typeof createRedisConnectivity>>,
      { readonly ok: true }
    >["value"];
    let observer: IoRedis;
    const prefix = `fugue:test:spend:${crypto.randomUUID()}`;

    beforeAll(async () => {
      if (liveRedisUrl === undefined) return;
      const connected = await createRedisConnectivity(liveRedisUrl);
      if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
      bundle = connected.value;
      const { Redis } = await import("ioredis");
      observer = new Redis(liveRedisUrl);
    });

    afterAll(async () => {
      if (liveRedisUrl === undefined) return;
      await observer.del(`${prefix}:spend`, `${prefix}:saturated`, `${prefix}:checkpoint`);
      await observer.quit();
      await bundle.disconnect();
    });

    it("commits concurrent additive deltas, marker union, and one spend TTL", async () => {
      const key = `${prefix}:spend`;
      const append = bundle.redis.appendSpend;
      if (append === undefined) throw new Error("appendSpend is not wired");
      const models = unpricedModels(["model-a", "model-z"]);
      if (models === undefined) throw new Error("expected canonical models");
      const delta = makeSpend({
        usage: "unknown",
        tokens: 3,
        calls: 1,
        usd: { kind: "unpriced", models, knownMicros: 2 as never },
      });
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () => append({ key, delta, ttlSec: 30 })),
      );
      expect(outcomes.every(isOk)).toBe(true);
      expect(await observer.hgetall(key)).toEqual({
        "$unpriced:006d006f00640065006c002d0061": "1",
        "$unpriced:006d006f00640065006c002d007a": "1",
        "$usage:unknown": "1",
        calls: "8",
        micros: "16",
        tokens: "24",
      });
      expect(await observer.ttl(key)).toBeGreaterThan(0);
    });

    it("keeps cumulative overflow readable by saturating all axes", async () => {
      const key = `${prefix}:saturated`;
      const append = bundle.redis.appendSpend;
      if (append === undefined) throw new Error("appendSpend is not wired");
      const amount = (value: number) => makeSpend({
        usage: "known",
        tokens: value,
        calls: value,
        usd: { kind: "priced", micros: value as never },
      });

      expect((await append({ key, delta: amount(Number.MAX_SAFE_INTEGER - 5) })).ok).toBe(true);
      expect((await append({ key, delta: amount(10) })).ok).toBe(true);
      expect(await observer.hgetall(key)).toEqual({
        calls: String(Number.MAX_SAFE_INTEGER),
        micros: String(Number.MAX_SAFE_INTEGER),
        tokens: String(Number.MAX_SAFE_INTEGER),
      });
    });

    it("keeps checkpoint EXEC behind WATCH and retries after a second-client mutation", async () => {
      if (liveRedisUrl === undefined) return;
      const { Redis } = await import("ioredis");
      const primary = new Redis(liveRedisUrl);
      const competitor = new Redis(liveRedisUrl);
      const spendKey = `${prefix}:interleaved-spend`;
      const checkpointKey = `${prefix}:interleaved-checkpoint`;
      let releaseReads: () => void = () => {};
      const readsReleased = new Promise<void>((resolve) => { releaseReads = resolve; });
      let reportReadsCaptured: () => void = () => {};
      const readsCaptured = new Promise<void>((resolve) => { reportReadsCaptured = resolve; });
      let hgetReads = 0;
      let multiCalls = 0;
      const client = new Proxy(primary, {
        get(target, property) {
          if (property === "hget") {
            return async (key: string, field: string) => {
              const value = await target.hget(key, field);
              hgetReads += 1;
              if (hgetReads === 3) {
                reportReadsCaptured();
                await readsReleased;
              }
              return value;
            };
          }
          if (property === "multi") {
            return (...args: Parameters<IoRedis["multi"]>) => {
              multiCalls += 1;
              return target.multi(...args);
            };
          }
          const member = Reflect.get(target, property, target) as unknown;
          return typeof member === "function" ? member.bind(target) : member;
        },
      }) as IoRedis;
      const redis = createIoredisRedisPort(client);
      const append = redis.appendSpend;
      const commit = redis.commitCheckpointAndRetainSpend;
      if (append === undefined || commit === undefined) {
        throw new Error("spend transaction operations are not wired");
      }

      try {
        await competitor.del(spendKey, checkpointKey);
        await competitor.hset(spendKey, "micros", "10", "tokens", "10", "calls", "10");
        const appended = append({
          key: spendKey,
          delta: makeSpend({
            usage: "known",
            tokens: 2,
            calls: 1,
            usd: { kind: "priced", micros: 1 as never },
          }),
        });
        await readsCaptured;

        const checkpointed = commit({
          checkpointKey,
          checkpointValue: "checkpoint",
          spendKey,
          checkpointTtlSec: 30,
          spendTtlSec: 60,
        });
        expect(multiCalls).toBe(0);
        await competitor.hincrby(spendKey, "tokens", 5);
        releaseReads();

        const [appendResult, checkpointResult] = await Promise.all([appended, checkpointed]);
        expect(appendResult.ok).toBe(true);
        expect(checkpointResult.ok).toBe(true);
        expect(hgetReads).toBe(6);
        expect(await competitor.hgetall(spendKey)).toEqual({
          calls: "11",
          micros: "11",
          tokens: "17",
        });
        expect(await competitor.get(checkpointKey)).toBe("checkpoint");
      } finally {
        releaseReads();
        await competitor.del(spendKey, checkpointKey);
        await Promise.all([primary.quit(), competitor.quit()]);
      }
    });

    it("atomically writes a checkpoint while retaining spend longer", async () => {
      const spendKey = `${prefix}:spend`;
      const checkpointKey = `${prefix}:checkpoint`;
      await observer.del(spendKey, checkpointKey);
      const append = bundle.redis.appendSpend;
      const commit = bundle.redis.commitCheckpointAndRetainSpend;
      if (append === undefined || commit === undefined) {
        throw new Error("checkpoint/spend operations are not wired");
      }
      const seeded = await append({
        key: spendKey,
        delta: makeSpend({
          usage: "known",
          tokens: 1,
          calls: 1,
          usd: { kind: "priced", micros: 1 as never },
        }),
        ttlSec: 5,
      });
      expect(seeded.ok).toBe(true);
      const result = await commit({
        checkpointKey,
        checkpointValue: "checkpoint",
        spendKey,
        checkpointTtlSec: 5,
        spendTtlSec: 30,
      });
      expect(result.ok).toBe(true);
      expect(await observer.get(checkpointKey)).toBe("checkpoint");
      const [checkpointTtl, spendTtl] = await Promise.all([
        observer.ttl(checkpointKey),
        observer.ttl(spendKey),
      ]);
      expect(checkpointTtl).toBeGreaterThan(0);
      expect(spendTtl).toBeGreaterThan(checkpointTtl);
    });
  },
);

// ── The checkpointer against a real server (round-25 code-reviewer-1) ────────
//
// Every layer of the host checkpointer is otherwise tested against a
// hand-written fake `RedisPort`, so nothing proved the REAL Redis commands
// round-trip: a fake cannot tell you that `hSet`'s field survives an HGETALL,
// that the TTL actually landed on the hash, or that the tenant-prefixed keys
// the ACL depends on are the keys that reach the server.
//
// `REDIS_URL`-gated like its sibling suites above. What it does NOT cover, and
// the reason that half is named rather than quietly dropped: crash-and-resume
// through a booted host, worker and registry with a real DAG. That needs a
// fixture this PR does not have; it is the follow-up FR-F1-007 asks for.
describe.skipIf(liveRedisUrl === undefined)(
  "createNamespacedCheckpointer — real Redis round trip",
  () => {
    let bundle: Extract<
      Awaited<ReturnType<typeof createRedisConnectivity>>,
      { readonly ok: true }
    >["value"];
    let observer: IoRedis;
    const runSuffix = crypto.randomUUID().slice(0, 8);
    const tenant = mkTenant("livetest");
    const dag = dagId("live-dag");
    const run = makeRunId(`live-run-${runSuffix}`);
    const node = makeNodeId("fan");

    beforeAll(async () => {
      if (liveRedisUrl === undefined) return;
      const connected = await createRedisConnectivity(liveRedisUrl);
      if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
      bundle = connected.value;
      const { Redis } = await import("ioredis");
      observer = new Redis(liveRedisUrl);
    });

    afterAll(async () => {
      if (liveRedisUrl === undefined) return;
      await observer.del(
        buildCheckpointMetaKey(tenant, dag, run),
        buildCheckpointNodesKey(tenant, dag, run),
      );
      await observer.quit();
      await bundle.disconnect();
    });

    it("round-trips indexed fan entries through real HSET/HGETALL under the tenant prefix", async () => {
      if (liveRedisUrl === undefined) return;
      const proven = asCheckpointerRedisPort(bundle.redis);
      if (proven === null) throw new Error("the real port must satisfy the checkpointer port");
      const checkpointer = createNamespacedCheckpointer(
        proven, tenant, dag, run, 60,
        { info: () => {}, warn: () => {}, error: () => {} },
      );

      expect((await checkpointer.setMeta(run, {
        dagId: dag,
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        nodeCount: 3,
      })).ok).toBe(true);

      for (const index of [0, 1, 2]) {
        const saved = await checkpointer.saveNode(
          run,
          { nodeId: node, output: { v: index * 10 }, completedAt: new Date("2026-01-01T00:00:01.000Z") },
          { index: mapIndex(index) },
        );
        expect(saved.ok).toBe(true);
      }

      const loaded = await checkpointer.load(run);
      if (!loaded.ok || loaded.value === null) throw new Error("expected a loaded run state");
      expect(Object.keys(loaded.value.nodes).length).toBe(3);
      const key1 = compositeNodeKey(node, { index: mapIndex(1) });
      expect(loaded.value.nodes[key1]?.output).toEqual({ v: 10 });
      expect(loaded.value.corruptNodeAddresses).toEqual([]);

      // Observed on the SERVER, not through the adapter: the keys really are
      // tenant-prefixed (the precondition the `~fugue:<tenant>:*` ACL rests on),
      // the hash really holds one field per index, and BOTH keys carry a TTL —
      // the HSET+EXPIRE pairing, verified where it actually matters.
      const nodesKey = buildCheckpointNodesKey(tenant, dag, run);
      const metaKey = buildCheckpointMetaKey(tenant, dag, run);
      expect(nodesKey.startsWith(`fugue:${tenant}:`)).toBe(true);
      expect(Object.keys(await observer.hgetall(nodesKey)).length).toBe(3);
      const [nodesTtl, metaTtl] = await Promise.all([
        observer.ttl(nodesKey),
        observer.ttl(metaKey),
      ]);
      expect(nodesTtl).toBeGreaterThan(0);
      expect(metaTtl).toBeGreaterThan(0);
    });

    it("reports a fresh run as null before any metadata exists", async () => {
      if (liveRedisUrl === undefined) return;
      const proven = asCheckpointerRedisPort(bundle.redis);
      if (proven === null) throw new Error("the real port must satisfy the checkpointer port");
      const fresh = makeRunId(`live-fresh-${runSuffix}`);
      const checkpointer = createNamespacedCheckpointer(
        proven, tenant, dag, fresh, 60,
        { info: () => {}, warn: () => {}, error: () => {} },
      );

      const loaded = await checkpointer.load(fresh);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) expect(loaded.value).toBeNull();
    });
  },
);
