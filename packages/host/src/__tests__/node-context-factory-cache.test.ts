/**
 * Unit tests for node-context-factory.ts — resolveTtl and the namespaced Redis
 * cache adapter (error degradation, corrupted JSON, failure-run reset).
 */
import { describe, expect, it } from "bun:test";
import { ok, err } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { RedisPort, LogPort } from "../ports.js";
import {
  resolveTtl,
  createNamespacedCache,
} from "../adapters/node-context-factory.js";
import { buildCacheKey } from "../domain/cache-keys.js";
import { collectLogs } from "../adapters/__tests__/fixtures/log-capture.js";
import {
  createMockRedis,
  failingRedis,
  makeDag,
  testDagId,
  TTL_SEC,
  testTenant,
} from "./_node-context-fixtures.js";

describe("resolveTtl", () => {
  it("converts cacheTtlMs to seconds using Math.ceil", () => {
    const dag = makeDag({ cacheTtlMs: 1500 });
    const ttl = resolveTtl(dag);
    expect(ttl.cacheTtlSec).toBe(2); // ceil(1500/1000) = 2
  });

  it("converts checkpointTtlMs to seconds using Math.ceil", () => {
    const dag = makeDag({ checkpointTtlMs: 999 });
    const ttl = resolveTtl(dag);
    expect(ttl.checkpointTtlSec).toBe(1); // ceil(999/1000) = 1
  });

  it("handles exact second values without rounding up", () => {
    const dag = makeDag({ cacheTtlMs: 5000 });
    const ttl = resolveTtl(dag);
    expect(ttl.cacheTtlSec).toBe(5);
  });

  it("handles zero ms", () => {
    const dag = makeDag({ cacheTtlMs: 0 });
    const ttl = resolveTtl(dag);
    expect(ttl.cacheTtlSec).toBe(0);
  });
});

// ── createNamespacedCache ──────────────────────────────────────────────────

describe("createNamespacedCache", () => {
  it("returns cache miss when key not found", async () => {
    const { redis } = createMockRedis();
    const { logger } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

    const result = await cache.get("my-key");
    expect(result).toEqual({ hit: false });
  });

  it("returns cache hit with deserialized value", async () => {
    const store = new Map([
      [buildCacheKey(testTenant, testDagId, "my-key"), JSON.stringify({ data: 42 })],
    ]);
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

    const result = await cache.get("my-key");
    expect(result).toEqual({ hit: true, value: { data: 42 } });
  });

  it("gracefully degrades to miss on Redis get failure", async () => {
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(failingRedis(), testTenant, testDagId, TTL_SEC, logger);

    const result = await cache.get("any-key");
    expect(result).toEqual({ hit: false });
    expect(logs.some(l => l.level === "warn" && l.msg.includes("Cache get failed"))).toBe(true);
  });

  it.each(["throw", "reject"] as const)(
    "gracefully degrades to miss when Redis get %ss",
    async (mode) => {
      const base = createMockRedis().redis;
      const redis: RedisPort = {
        ...base,
        get: mode === "throw"
          ? () => { throw new Error("get invocation escaped"); }
          : async () => Promise.reject(new Error("get await escaped")),
      };
      const { logger, logs } = collectLogs();
      const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

      expect(await cache.get("hostile-get")).toEqual({ hit: false });
      const line = logs.find((entry) => entry.msg.includes("Cache get failed"));
      expect(line?.level).toBe("warn");
      expect(String(line?.data?.["error"])).toContain(mode === "throw" ? "invocation" : "await");
    },
  );

  it("treats corrupted JSON as cache miss", async () => {
    const store = new Map([
      [buildCacheKey(testTenant, testDagId, "bad"), "not-json{{{"],
    ]);
    const { redis } = createMockRedis(store);
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

    const result = await cache.get("bad");
    expect(result).toEqual({ hit: false });
    expect(logs.some(l => l.msg.includes("corrupted"))).toBe(true);
  });

  it("set writes serialized value to Redis", async () => {
    const store = new Map<string, string>();
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

    await cache.set("k", { value: "hello" });
    const expectedKey = buildCacheKey(testTenant, testDagId, "k");
    expect(store.get(expectedKey)).toBe(JSON.stringify({ value: "hello" }));
  });

  it("set is best-effort — returns ok on Redis failure", async () => {
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(failingRedis(), testTenant, testDagId, TTL_SEC, logger);

    const result = await cache.set("k", "v");
    expect(result.ok).toBe(true);
    expect(logs.some(l => l.level === "warn" && l.msg.includes("Cache set failed"))).toBe(true);
  });

  it.each(["throw", "reject"] as const)(
    "keeps cache writes best-effort when Redis set %ss",
    async (mode) => {
      const base = createMockRedis().redis;
      const redis: RedisPort = {
        ...base,
        set: mode === "throw"
          ? () => { throw new Error("set invocation escaped"); }
          : async () => Promise.reject(new Error("set await escaped")),
      };
      const { logger, logs } = collectLogs();
      const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

      expect(await cache.set("hostile-set", { safe: true })).toEqual(ok(undefined));
      const line = logs.find((entry) => entry.msg.includes("Cache set failed"));
      expect(line?.level).toBe("warn");
      expect(String(line?.data?.["error"])).toContain(mode === "throw" ? "invocation" : "await");
    },
  );

  it("cache fallback outcomes survive a throwing logger and report through guarded stderr", async () => {
    const diagnostics: string[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown): boolean => {
      diagnostics.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const throwingLogger: LogPort = {
        info: () => {},
        warn: () => { throw new Error("logger failed"); },
        error: () => { throw new Error("logger failed"); },
      };
      const failed = createNamespacedCache(
        failingRedis(), testTenant, testDagId, TTL_SEC, throwingLogger,
      );
      expect(await failed.get("missing")).toEqual({ hit: false });
      expect((await failed.set("key", "value")).ok).toBe(true);

      const corruptedStore = new Map([
        [buildCacheKey(testTenant, testDagId, "corrupt"), "not-json{{{"],
      ]);
      const corrupted = createNamespacedCache(
        createMockRedis(corruptedStore).redis,
        testTenant,
        testDagId,
        TTL_SEC,
        throwingLogger,
      );
      expect(await corrupted.get("corrupt")).toEqual({ hit: false });

      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect((await corrupted.set("cyclic", cyclic)).ok).toBe(true);
      expect(diagnostics.some((line) => line.includes("[host diagnostic fallback]"))).toBe(true);
      expect(diagnostics.some((line) => line.includes("logger failed"))).toBe(true);
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  it("set handles non-serializable values gracefully", async () => {
    const { redis } = createMockRedis();
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const result = await cache.set("k", circular);
    expect(result.ok).toBe(true);
    expect(logs.some(l => l.msg.includes("not serializable"))).toBe(true);
  });

  it("rejects top-level undefined, function, and symbol before calling Redis", async () => {
    const { redis, calls } = createMockRedis();
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, TTL_SEC, logger);

    for (const [key, value] of [
      ["undefined", undefined],
      ["function", () => "not-json"],
      ["symbol", Symbol("not-json")],
    ] as const) {
      expect((await cache.set(key, value)).ok).toBe(true);
    }

    expect(calls.filter((call) => call.op === "set")).toHaveLength(0);
    const diagnostics = logs.filter((line) => line.msg.includes("not serializable"));
    expect(diagnostics).toHaveLength(3);
    expect(diagnostics.every((line) => String(line.data?.["error"]).includes("returned undefined")))
      .toBe(true);
  });

  it("escalates to error level after consecutive failures", async () => {
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(failingRedis(), testTenant, testDagId, TTL_SEC, logger);

    // Trigger 10 failures to exceed threshold
    for (let i = 0; i < 10; i++) {
      await cache.set(`k${i}`, "v");
    }

    const errorLogs = logs.filter(l => l.level === "error");
    expect(errorLogs.length).toBeGreaterThan(0);
    expect(errorLogs[0]!.msg).toContain("exceeded threshold");
  });

  it.each([
    ["get", "Cache get failed — graceful degradation to miss"],
    ["set", "Cache set failed — Redis error"],
  ] as const)("a successful %s ends the failure run, so the next failure warns from 1", async (op, warning) => {
    const { logger, logs } = collectLogs();
    const healthy = createMockRedis().redis;
    let redisDown = true;
    const down = err<HostError>({ kind: "redis-unavailable", operation: op });
    const flaky: RedisPort = {
      ...healthy,
      get: async (key) => redisDown ? down : healthy.get(key),
      set: async (key, value, opts) => redisDown ? down : healthy.set(key, value, opts),
    };
    const cache = createNamespacedCache(flaky, testTenant, testDagId, TTL_SEC, logger);
    const call = (key: string) => op === "get" ? cache.get(key) : cache.set(key, "v");

    for (let i = 0; i < 9; i++) await call(`k${i}`);
    redisDown = false;
    await call("recovered");
    redisDown = true;
    await call("again");

    expect(logs.filter((l) => l.level === "error")).toEqual([]);
    const last = logs.at(-1);
    expect(last?.level).toBe("warn");
    expect(last?.msg).toBe(warning);
    expect(last?.data?.["consecutiveFailures"]).toBe(1);
  });
});

// ── No node output is stored (ADR-0126) ─────────────────────────────────────
