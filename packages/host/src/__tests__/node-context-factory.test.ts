/**
 * Unit tests for node-context-factory.ts
 *
 * Tests resolveTtl, createNamespacedCache (error degradation, corrupted JSON),
 * and createNamespacedCheckpointWriter (durability failures reject).
 */

import { describe, it, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemorySpendLedger } from "../adapters/spend-ledger-memory.js";
import { fromJson, ok, err, dagId, runId as makeRunId, nodeId as makeNodeId, gitSha, noopTracer, noopObserver, RecordingObserver, otelTracer, piiScrubber, createHttpCapability, systemClock, observedOf, usdToMicros, tokensOnly, NO_SPEND, mapIndex, freshnessExecutionEpoch } from "@fuguejs/framework";
import type {
  Result,
  RunId,
  NodeId,
  LlmClient,
  LlmRequest,
  LlmResponse,
  SendWithToolsRequest,
  NodeContext,
  FrameworkError,
} from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { RedisPort, RedisSpendAppend, LogPort, SharedInfra } from "../ports.js";
import type { SpendLedgerPort } from "../ports.js";
import type { RegisteredDag } from "../domain/registry.js";
import { z } from "zod";
import {
  resolveTtl,
  createNamespacedCache,
  createNamespacedCheckpointWriter,
  createNodeContextForDag,
  type CreateNodeContextOptions,
} from "../adapters/node-context-factory.js";
import { buildCacheKey, buildCheckpointKey } from "../domain/cache-keys.js";
import { unbrokeredAccessOf } from "../domain/run-authority.js";
import type { EntraObjectId, EntraPrincipal, EntraTenantId, RealmSubject, RunAuthority } from "../domain/run-authority-contract.js";
// The wiring tests are authority-agnostic: the context hands whatever authority
// it is given through untouched, so they run under the admin's run on an
// unbrokered host.
import { UNBROKERED_AUTHORITY } from "./fixtures/run-authority-fakes.js";
import { createFileSpendLedger } from "../adapters/spend-ledger-file.js";
import { applyRedisSpendAppend } from "./fixtures/redis-spend-fake.js";
import { collectLogs } from "../adapters/__tests__/fixtures/log-capture.js";
import { mkTenant } from "./fixtures/host-boot-fakes.js";

/** The realm Entra principal a user's run names its initiator by (FR-020); attribution only. */
const USER_ENTRA: EntraPrincipal = {
  oid: "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f" as EntraObjectId,
  tid: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9" as EntraTenantId,
};

interface AugmentedLlmClient extends LlmClient {
  readonly sendAlias: LlmClient["sendStructured"];
}

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    criticLlm: LlmClient;
    augmentedLlm: AugmentedLlmClient;
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

const testDagId = dagId("test-dag");
const testRunId = makeRunId("run-001");
const testNodeId = makeNodeId("node-a");
// Every key builder + namespaced adapter is now tenant-scoped. The unit tests
// here use a single fixed tenant; setup and assertion both go through the same
// constant, so the prefix is consistent regardless of its literal value.
const testTenant = mkTenant("eng");

const memoryLedgerMetadata = Object.freeze({
  role: "redis-fallback" as const,
  backend: "memory" as const,
  durability: "process" as const,
});

const makeDag = (overrides?: Partial<RegisteredDag["config"]>): RegisteredDag => ({
  id: testDagId,
  team: "eng",
  route: "/dags/test-dag/run",
  dag: { id: "test-dag", nodes: [], edges: [] } as any,
  inputSchema: z.any(),
  config: {
    route: "/dags/test-dag/run",
    timeout: 30_000,
    maxConcurrency: 10,
    ...overrides,
  },
  meta: { description: "test", version: "1.0.0" },
  loadedAt: 1000,
  sha: gitSha("abc123"),
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: "/tmp/dags/eng/test-dag/dag.ts",
});

const createMockRedis = (store: Map<string, string> = new Map()): {
  redis: RedisPort;
  calls: { op: string; key: string }[];
} => {
  const calls: { op: string; key: string }[] = [];
  // Hashes live apart from strings because Redis's do: a GET of a hash key is a
  // type error there, so a fake that blurred them would hide an adapter
  // reaching for the wrong one. Present at all because the node context now
  // wires a `checkpointer` capability over these two primitives (F1 PR-B).
  const hashes = new Map<string, Map<string, string>>();
  const redis: RedisPort = {
    get: async (key) => {
      calls.push({ op: "get", key });
      const val = store.get(key);
      return ok(val ?? null);
    },
    set: async (key, value) => {
      calls.push({ op: "set", key });
      store.set(key, value);
      return ok(null);
    },
    del: async (key) => {
      calls.push({ op: "del", key });
      store.delete(key);
      return ok(1);
    },
    keys: async (pattern) => {
      const prefix = pattern.replace(/\*$/, "");
      return ok([...store.keys()].filter(k => k.startsWith(prefix)));
    },
    scan: async (pattern, _cursor = "0") => {
      const prefix = pattern.replace(/\*$/, "");
      return ok({ cursor: "0", keys: [...store.keys()].filter(k => k.startsWith(prefix)) });
    },
    setNx: async (key, value) => {
      if (store.has(key)) return ok(false);
      store.set(key, value);
      return ok(true);
    },
    sAdd: async () => ok(1),
    sRem: async () => ok(1),
    sMembers: async () => ok([]),
    hGetAll: async (key) => {
      calls.push({ op: "hGetAll", key });
      return ok(Object.fromEntries(hashes.get(key) ?? new Map<string, string>()));
    },
    hSet: async (key, field, value) => {
      calls.push({ op: "hSet", key });
      const hash = hashes.get(key) ?? new Map<string, string>();
      hash.set(field, value);
      hashes.set(key, hash);
      return ok(undefined);
    },
  };
  return { redis, calls };
};

const failingRedis = (): RedisPort => ({
  get: async () => err({ kind: "redis-unavailable", operation: "get" } as HostError),
  set: async () => err({ kind: "redis-unavailable", operation: "set" } as HostError),
  del: async () => err({ kind: "redis-unavailable", operation: "del" } as HostError),
  keys: async () => err({ kind: "redis-unavailable", operation: "keys" } as HostError),
  scan: async () => err({ kind: "redis-unavailable", operation: "scan" } as HostError),
  setNx: async () => err({ kind: "redis-unavailable", operation: "setnx" } as HostError),
  sAdd: async () => err({ kind: "redis-unavailable", operation: "sadd" } as HostError),
  sRem: async () => err({ kind: "redis-unavailable", operation: "srem" } as HostError),
  sMembers: async () => err({ kind: "redis-unavailable", operation: "smembers" } as HostError),
});

// ── resolveTtl ─────────────────────────────────────────────────────────────

/**
 * THE one shared-infra fixture. It was redefined verbatim in six places (plus
 * two parameterized-but-identical copies) — every copy carrying the same stub
 * llm/redis/tracer/logger — so a change to what `SharedInfra` requires had to be
 * remembered eight times. `capabilities` defaults to none; the tests that care
 * pass the handles they are actually asserting on.
 */
const baseSharedInfra = (
  capabilities: SharedInfra["capabilities"] = [],
): SharedInfra => ({
  llm: { chat: async () => ({ content: "", usage: { inputTokens: 0, outputTokens: 0 } }) } as any,
  llmPricingModel: { kind: "request" },
  redis: createMockRedis().redis,
  spendLedger: createInMemorySpendLedger(),
  tracer: noopTracer,
  observer: noopObserver,
  contentFilter: null,
  prompts: null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  capabilities,
});

type TestContextOptions = {
  readonly shared?: SharedInfra;
  readonly dag?: RegisteredDag;
  readonly run?: RunId;
  readonly signal?: AbortSignal;
  readonly authority?: RunAuthority;
};

/** Defaults the run identity and wiring; focused cases vary only their seam. */
const createTestContext = (opts: TestContextOptions = {}) =>
  createNodeContextForDag(
    opts.shared ?? baseSharedInfra(),
    opts.dag ?? makeDag(),
    opts.run ?? testRunId,
    opts.signal ?? new AbortController().signal,
    opts.authority ?? UNBROKERED_AUTHORITY,
  );

/**
 * ONE client fake and ONE request shape for the file.
 *
 * These were defined three times in three describe blocks — the third copy
 * added while closing a round-2 finding, in a file whose own fixture comment
 * already flagged the duplication once. Nothing about them is block-specific.
 */
const fakeLlm = (tokensIn: number, tokensOut: number) => {
  const calls: NodeId[] = [];
  const llm: LlmClient = {
    sendStructured: async <O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      calls.push(req.nodeId);
      return ok({ output: {} as O, ...tokensOnly(tokensIn, tokensOut), rawText: "" });
    },
    sendWithTools: async <O>(req: SendWithToolsRequest<O>, _ctx: NodeContext): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      calls.push(req.nodeId);
      return ok({ output: {} as O, ...tokensOnly(tokensIn, tokensOut), rawText: "" });
    },
  };
  return { llm, calls };
};

const structuredReq = (): LlmRequest<unknown> => ({
  system: "s",
  user: "u",
  model: "m",
  schema: z.unknown(),
  nodeId: testNodeId,
});

/** Same request on a PRICED model, so a usd ceiling compares a real cost. */
const pricedReq = (): LlmRequest<unknown> => ({ ...structuredReq(), model: "gpt-4o" });

describe("resolveTtl", () => {
  it("returns undefined for both when no TTL configured", () => {
    const dag = makeDag();
    const ttl = resolveTtl(dag);
    expect(ttl.cacheTtlSec).toBeUndefined();
    expect(ttl.checkpointTtlSec).toBeUndefined();
  });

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
    const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

    const result = await cache.get("my-key");
    expect(result).toEqual({ hit: false });
  });

  it("returns cache hit with deserialized value", async () => {
    const store = new Map([
      [buildCacheKey(testTenant, testDagId, "my-key"), JSON.stringify({ data: 42 })],
    ]);
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

    const result = await cache.get("my-key");
    expect(result).toEqual({ hit: true, value: { data: 42 } });
  });

  it("gracefully degrades to miss on Redis get failure", async () => {
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(failingRedis(), testTenant, testDagId, undefined, logger);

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
      const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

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
    const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

    const result = await cache.get("bad");
    expect(result).toEqual({ hit: false });
    expect(logs.some(l => l.msg.includes("corrupted"))).toBe(true);
  });

  it("set writes serialized value to Redis", async () => {
    const store = new Map<string, string>();
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

    await cache.set("k", { value: "hello" });
    const expectedKey = buildCacheKey(testTenant, testDagId, "k");
    expect(store.get(expectedKey)).toBe(JSON.stringify({ value: "hello" }));
  });

  it("set is best-effort — returns ok on Redis failure", async () => {
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(failingRedis(), testTenant, testDagId, undefined, logger);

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
      const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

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
        failingRedis(), testTenant, testDagId, undefined, throwingLogger,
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
        undefined,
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
    const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const result = await cache.set("k", circular);
    expect(result.ok).toBe(true);
    expect(logs.some(l => l.msg.includes("not serializable"))).toBe(true);
  });

  it("rejects top-level undefined, function, and symbol before calling Redis", async () => {
    const { redis, calls } = createMockRedis();
    const { logger, logs } = collectLogs();
    const cache = createNamespacedCache(redis, testTenant, testDagId, undefined, logger);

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
    const cache = createNamespacedCache(failingRedis(), testTenant, testDagId, undefined, logger);

    // Trigger 10 failures to exceed threshold
    for (let i = 0; i < 10; i++) {
      await cache.set(`k${i}`, "v");
    }

    const errorLogs = logs.filter(l => l.level === "error");
    expect(errorLogs.length).toBeGreaterThan(0);
    expect(errorLogs[0].msg).toContain("exceeded threshold");
  });

  it("a successful set ends the failure run, so the next failure warns from 1", async () => {
    const { logger, logs } = collectLogs();
    const healthy = createMockRedis().redis;
    let redisDown = true;
    const flaky: RedisPort = {
      ...healthy,
      set: async (key, value, opts) =>
        redisDown
          ? err({ kind: "redis-unavailable", operation: "set" } as HostError)
          : healthy.set(key, value, opts),
    };
    const cache = createNamespacedCache(flaky, testTenant, testDagId, undefined, logger);

    for (let i = 0; i < 9; i++) await cache.set(`k${i}`, "v");
    redisDown = false;
    await cache.set("recovered", "v");
    redisDown = true;
    await cache.set("again", "v");

    expect(logs.filter((l) => l.level === "error")).toEqual([]);
    const last = logs.at(-1);
    expect(last?.level).toBe("warn");
    expect(last?.msg).toBe("Cache set failed — Redis error");
    expect(last?.data?.["consecutiveFailures"]).toBe(1);
  });
});

// ── createNamespacedCheckpointWriter ───────────────────────────────────────

describe("createNamespacedCheckpointWriter", () => {
  it("writes checkpoint with correct namespaced key", async () => {
    const store = new Map<string, string>();
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const writer = createNamespacedCheckpointWriter(redis, testTenant, testDagId, testRunId, undefined, logger);

    await writer.write(testRunId, testNodeId, { output: "done" });

    const expectedKey = buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId);
    expect(store.get(expectedKey)).toBe(JSON.stringify({ output: "done" }));
  });

  it("threads the full mapped-child scope into Redis without changing root keys", async () => {
    const store = new Map<string, string>();
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const writer = createNamespacedCheckpointWriter(redis, testTenant, testDagId, testRunId, undefined, logger);

    const scope = { mapNodeId: makeNodeId("fan"), index: mapIndex(2), executionEpoch: freshnessExecutionEpoch(3) };
    await writer.write(testRunId, testNodeId, { output: "idx-2" }, scope);

    const indexedKey = buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId, scope);
    expect(indexedKey.endsWith(`fan@${testNodeId}@2@3`)).toBe(true);
    expect(store.get(indexedKey)).toBe(JSON.stringify({ output: "idx-2" }));
  });

  it("maps, indices and epochs write distinct records alongside the canonical node", async () => {
    const store = new Map<string, string>();
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const writer = createNamespacedCheckpointWriter(redis, testTenant, testDagId, testRunId, undefined, logger);

    await writer.write(testRunId, testNodeId, { at: "canonical" });
    const scopes = [
      { mapNodeId: makeNodeId("fan"), index: mapIndex(0), executionEpoch: freshnessExecutionEpoch(0) },
      { mapNodeId: makeNodeId("fan"), index: mapIndex(1), executionEpoch: freshnessExecutionEpoch(0) },
      { mapNodeId: makeNodeId("other"), index: mapIndex(0), executionEpoch: freshnessExecutionEpoch(0) },
      { mapNodeId: makeNodeId("fan"), index: mapIndex(0), executionEpoch: freshnessExecutionEpoch(1) },
    ];
    for (const [at, scope] of scopes.entries()) await writer.write(testRunId, testNodeId, { at }, scope);

    expect(store.size).toBe(5);
    expect(store.get(buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId)))
      .toBe(JSON.stringify({ at: "canonical" }));
    for (const [at, scope] of scopes.entries()) {
      expect(store.get(buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId, scope)))
        .toBe(JSON.stringify({ at }));
    }
  });

  describe.each([
    ["root", undefined, "fugue:eng:test-dag:run-001:node-a"],
    ["mapped", { mapNodeId: makeNodeId("fan"), index: mapIndex(2), executionEpoch: freshnessExecutionEpoch(3) }, "fugue:eng:test-dag:run-001:fan@node-a@2@3"],
  ] as const)("%s run binding", (_label, scope, expectedKey) => {
    it.each([undefined, 30])("rejects another run without Redis effects (TTL %s), then accepts the bound run", async (ttl) => {
      const store = new Map([[expectedKey, JSON.stringify({ output: "prior" })]]);
      const { redis, calls } = createMockRedis(store);
      const { logger } = collectLogs();
      const writer = createNamespacedCheckpointWriter(redis, testTenant, testDagId, testRunId, ttl, logger);

      await expect(writer.write(makeRunId("run-other"), testNodeId, { output: "wrong" }, scope))
        .rejects.toThrow("checkpoint writer is scoped to run run-001 and was asked for run-other");

      expect(calls).toEqual([]);
      expect([...store]).toEqual([[expectedKey, JSON.stringify({ output: "prior" })]]);

      await writer.write(testRunId, testNodeId, { output: "accepted" }, scope);
      expect(calls).toEqual([{ op: "set", key: expectedKey }]);
      expect([...store]).toEqual([[expectedKey, JSON.stringify({ output: "accepted" })]]);
    });
  });

  it("rejects a wrong run before observing the value or encoding mapped scope", async () => {
    const { redis, calls } = createMockRedis();
    const { logger, logs } = collectLogs();
    const writer = createNamespacedCheckpointWriter(redis, testTenant, testDagId, testRunId, 30, logger);
    let valueReads = 0;
    let scopeReads = 0;
    const value = {
      get output() { valueReads += 1; throw new Error("value must not be read"); },
    };
    const scope = {
      get mapNodeId(): NodeId { scopeReads += 1; throw new Error("scope must not be encoded"); },
      index: mapIndex(2),
      executionEpoch: freshnessExecutionEpoch(3),
    };

    for (const address of [undefined, scope]) {
      await expect(writer.write(makeRunId("run-other"), testNodeId, value, address))
        .rejects.toThrow("checkpoint writer is scoped to run run-001 and was asked for run-other");
    }
    expect(valueReads).toBe(0);
    expect(scopeReads).toBe(0);
    expect(calls).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("rejects on Redis failure so runDag can surface checkpoint-write-failed", async () => {
    const { logger, logs } = collectLogs();
    const writer = createNamespacedCheckpointWriter(failingRedis(), testTenant, testDagId, testRunId, undefined, logger);

    await expect(writer.write(testRunId, testNodeId, { data: 1 })).rejects.toThrow(
      /^Checkpoint persistence failed$/,
    );
    expect(logs.some(l => l.msg.includes("Checkpoint write failed"))).toBe(true);
  });

  it("routes thrown Redis writes through contextual threshold escalation", async () => {
    const redis: RedisPort = {
      ...createMockRedis().redis,
      set: async () => { throw new Error("socket reset during checkpoint"); },
    };
    const { logger, logs } = collectLogs();
    const writer = createNamespacedCheckpointWriter(
      redis,
      testTenant,
      testDagId,
      testRunId,
      undefined,
      logger,
    );

    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expect(writer.write(testRunId, testNodeId, { attempt })).rejects.toThrow(
        /^Checkpoint persistence failed$/,
      );
    }

    const escalated = logs.find((line) => line.level === "error");
    expect(escalated?.msg).toContain("Checkpoint write failures exceeded threshold");
    expect(escalated?.data).toMatchObject({
      key: buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId),
      dagId: testDagId,
      runId: testRunId,
      nodeId: testNodeId,
      error: "socket reset during checkpoint",
      consecutiveFailures: 10,
    });
  });

  it("a successful checkpoint write ends the failure run, so the next failure warns from 1", async () => {
    const healthy = createMockRedis().redis;
    let redisDown = true;
    const flaky: RedisPort = {
      ...healthy,
      set: async (key, value, opts) =>
        redisDown ? err({ kind: "redis-unavailable", operation: "set" } as HostError) : healthy.set(key, value, opts),
    };
    const { logger, logs } = collectLogs();
    const writer = createNamespacedCheckpointWriter(flaky, testTenant, testDagId, testRunId, undefined, logger);

    for (let attempt = 0; attempt < 9; attempt += 1) {
      await expect(writer.write(testRunId, testNodeId, { attempt })).rejects.toThrow(/^Checkpoint persistence failed$/);
    }
    redisDown = false;
    await writer.write(testRunId, testNodeId, { recovered: true });
    redisDown = true;
    await expect(writer.write(testRunId, testNodeId, { again: true })).rejects.toThrow(/^Checkpoint persistence failed$/);

    expect(logs.filter((l) => l.level === "error")).toEqual([]);
    const last = logs.at(-1);
    expect(last?.level).toBe("warn");
    expect(last?.msg).toBe("Checkpoint write failed — Redis error");
    expect(last?.data?.["consecutiveFailures"]).toBe(1);
  });

  it("logs full typed Redis diagnostics server-side but throws no key or driver detail", async () => {
    const sensitiveKey = buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId);
    const redis: RedisPort = {
      ...createMockRedis().redis,
      set: async () => err({
        kind: "redis-unavailable",
        operation: `SET ${sensitiveKey}: NOPERM raw-driver-secret`,
      }),
    };
    const { logger, logs } = collectLogs();
    const writer = createNamespacedCheckpointWriter(
      redis, testTenant, testDagId, testRunId, undefined, logger,
    );

    let boundaryMessage = "";
    try {
      await writer.write(testRunId, testNodeId, { data: 1 });
    } catch (error) {
      boundaryMessage = error instanceof Error ? error.message : String(error);
    }

    expect(boundaryMessage).toBe("Checkpoint persistence failed");
    expect(boundaryMessage).not.toContain(String(testTenant));
    expect(boundaryMessage).not.toContain(String(testDagId));
    expect(boundaryMessage).not.toContain(String(testRunId));
    expect(boundaryMessage).not.toContain(String(testNodeId));
    expect(boundaryMessage).not.toContain("raw-driver-secret");
    expect(String(logs[0]?.data?.["error"])).toContain(sensitiveKey);
    expect(String(logs[0]?.data?.["error"])).toContain("raw-driver-secret");
  });

  it.each([
    ["cyclic", (() => { const value: Record<string, unknown> = {}; value.self = value; return value; })()],
    ["BigInt", { amount: 1n }],
    ["non-finite number", { nested: { score: Number.NaN } }],
    ["function property", { nested: { run: () => 1 } }],
    ["symbol property", { nested: { marker: Symbol("x") } }],
    ["custom toJSON", { value: 1, toJSON: () => ({ value: 2 }) }],
  ])("rejects a %s checkpoint value as non-serializable", async (_label, value) => {
    const { redis } = createMockRedis();
    const { logger, logs } = collectLogs();
    const writer = createNamespacedCheckpointWriter(redis, testTenant, testDagId, testRunId, undefined, logger);

    await expect(writer.write(testRunId, testNodeId, value)).rejects.toThrow(/not serializable/);
    expect(logs.some(l => l.msg.includes("not serializable"))).toBe(true);
  });

  it("losslessly round-trips Map, Set, Date, and explicit undefined", async () => {
    const store = new Map<string, string>();
    const { redis } = createMockRedis(store);
    const { logger } = collectLogs();
    const writer = createNamespacedCheckpointWriter(
      redis, testTenant, testDagId, testRunId, undefined, logger,
    );
    const value = {
      byNode: new Map([[testNodeId, new Set(["approved"])]]),
      at: new Date("2026-08-23T07:00:00.000Z"),
      optional: undefined,
    };

    await writer.write(testRunId, testNodeId, value);

    const key = buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId);
    expect(fromJson(store.get(key)!)).toEqual(value);
  });

  it("preserves the checkpoint failure when the logger throws", async () => {
    const throwingLogger: LogPort = {
      info: () => {},
      warn: () => { throw new Error("logger failed"); },
      error: () => { throw new Error("logger failed"); },
    };
    const writer = createNamespacedCheckpointWriter(
      failingRedis(), testTenant, testDagId, testRunId, undefined, throwingLogger,
    );

    await expect(writer.write(testRunId, testNodeId, { data: 1 })).rejects.toThrow(
      /^Checkpoint persistence failed$/,
    );
  });
});

// ── Built-in http capability wiring (ADR-0051) ──────────────────────────────

describe("createNodeContextForDag — built-in http capability", () => {
  // Regression guard: main.ts wires `createHttpCapability()` into
  // `sharedInfra.capabilities`. If that wiring is dropped, `ctx.http` is null
  // and any `requires: ["http"]` DAG fails the boot-time capability check.
  it("surfaces a usable http client when the handle is wired into capabilities", async () => {
    const shared = baseSharedInfra([createHttpCapability()]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.http).not.toBeNull();
    // The presence check `ctx.http != null` is exactly what
    // `validateCapabilities` gates a `requires: ["http"]` node on.
    expect(typeof ctx.http?.get).toBe("function");
    expect(typeof ctx.http?.post).toBe("function");
  });

  it("leaves http null when no http handle is wired (documents the gap the wiring closes)", async () => {
    const shared = baseSharedInfra([]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.http).toBeNull();
  });

  // Regression guard: main.ts wires `{ name: "clock", client: systemClock }`
  // into `sharedInfra.capabilities`. If that wiring is dropped, `ctx.clock` is
  // null and any `requires: ["clock"]` DAG (e.g. golden example 09) fails the
  // boot-time capability check — exactly the gap the prior pass left when it
  // migrated the clock from a factory seam to a capability without host wiring.
  it("surfaces a usable clock when the handle is wired into capabilities", async () => {
    const shared = baseSharedInfra([{ name: "clock", client: systemClock }]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.clock).not.toBeNull();
    // The presence check `ctx.clock != null` is what `validateCapabilities`
    // gates a `requires: ["clock"]` node on.
    expect(typeof ctx.clock?.now).toBe("function");
    expect(ctx.clock?.now()).toBeInstanceOf(Date);
  });

  it("leaves clock null when no clock handle is wired (documents the gap the wiring closes)", async () => {
    const shared = baseSharedInfra([]);
    const { ctx } = await createTestContext({ shared });

    expect(ctx.clock).toBeNull();
  });

  // Regression guard for round-24 C3, and the one that would have caught it at
  // the time. `createMapNode` declares `requires: ["checkpointer"]`
  // unconditionally, so a host that does not wire the capability refuses EVERY
  // DAG containing a map node at the boot-time capability gate — the feature
  // shipped unreachable from the only runtime that runs DAGs in production.
  //
  // Unlike `http`/`clock`, this one CANNOT come from `sharedInfra.capabilities`:
  // its key namespace is `fugue:<tenant>:<dagId>:<runId>:…` and none of the
  // three are known until the run is, so the factory builds it per run.
  it("surfaces a readable checkpointer, wired per run rather than from boot capabilities", async () => {
    const shared = baseSharedInfra([]);
    const { ctx } = await createTestContext({ shared });

    // The presence check `ctx.checkpointer != null` is exactly what
    // `validateCapabilities` gates a `requires: ["checkpointer"]` node on.
    expect(ctx.checkpointer ?? null).not.toBeNull();
    expect(typeof ctx.checkpointer?.load).toBe("function");
    expect(typeof ctx.checkpointer?.saveNode).toBe("function");
    expect(typeof ctx.checkpointer?.setMeta).toBe("function");
  });

  it("round-trips one fan index through the wired checkpointer, under the tenant prefix", async () => {
    const { redis, calls } = createMockRedis();
    const shared = { ...baseSharedInfra([]), redis };
    const { ctx } = await createTestContext({ shared });
    if (ctx.checkpointer === null) throw new Error("expected a wired checkpointer");

    expect((await ctx.checkpointer.setMeta(testRunId, {
      dagId: testDagId,
      startedAt: new Date("2026-01-01T00:00:00.000Z"),
      nodeCount: 1,
    })).ok).toBe(true);
    expect((await ctx.checkpointer.saveNode(
      testRunId,
      { nodeId: testNodeId, output: { v: 7 }, completedAt: new Date("2026-01-01T00:00:01.000Z") },
      { index: mapIndex(3) },
    )).ok).toBe(true);

    const loaded = await ctx.checkpointer.load(testRunId);
    if (!loaded.ok || loaded.value === null) throw new Error("expected a loaded run state");
    expect(Object.values(loaded.value.nodes)[0]?.output).toEqual({ v: 7 });
    // Every key it reached for is tenant-scoped — the invariant a global
    // `chkpt:<runId>` backend would break (AD-4 / US2 / SC-001).
    for (const call of calls) {
      expect(call.key.startsWith(`fugue:${testTenant}:`)).toBe(true);
    }
  });

  // The SAFE branch, stated as behavior rather than left to inference: a port
  // that cannot back a checkpointer yields no capability at all, so the gate
  // refuses the run before any node executes instead of a TypeError mid-fan.
  it("wires no checkpointer when the Redis port lacks hash primitives, and says so", async () => {
    const { redis } = createMockRedis();
    const { hGetAll: _hGetAll, hSet: _hSet, ...hashless } = redis;
    const { logger, logs } = collectLogs();
    const shared = { ...baseSharedInfra([]), redis: hashless, logger };
    const { ctx } = await createTestContext({ shared });

    // `undefined`, not `null`: a custom (registry-augmented) capability that was
    // never wired is simply an absent property, where an unwired BUILT-IN is an
    // explicit null. `validateCapabilities` gates on `== null`, which is exactly
    // why it covers both — so the assertion is written the way the gate reads it
    // rather than pinning one of the two spellings.
    expect(ctx.checkpointer ?? null).toBeNull();
    expect(logs.some((l) =>
      l.level === "warn" && l.msg.includes("checkpointer capability unavailable"))).toBe(true);
  });
});

// ── Fail-closed tenant derivation (SECURITY: AD-4 / US2 / SC-001) ────────────
//
// createNodeContextForDag derives the tenant for EVERY Redis key from the DAG's
// owning `team` via the canonical `tenantId` smart constructor. A team that is
// not a valid tenant id (contains `:`, a glob metacharacter, or is over 64
// chars) would, if interpolated unchecked, ESCAPE the `fugue:<tenant>:` prefix
// and defeat the per-tenant Redis ACL. The factory REFUSES (throws) rather than
// emit an unscoped key — this is THE production seam that prevents an
// ACL-escaping key, so it must stay fail-closed.

describe("createNodeContextForDag — fail-closed tenant derivation (AD-4 / US2 / SC-001)", () => {
  it("REFUSES (throws) when the DAG's owning team contains a colon — never emits a key that escapes the tenant prefix", async () => {
    // A team with a `:` cannot be a TenantId (`:` is the key-segment delimiter);
    // interpolating it unchecked would forge a sibling namespace
    // (`fugue:evil:ns:...`). The factory must throw before any key is built.
    const evilTeamDag: RegisteredDag = { ...makeDag(), team: "evil:ns" };
    const promise = createNodeContextForDag(
      baseSharedInfra(),
      evilTeamDag,
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
    );
    await expect(promise).rejects.toThrow(/invalid owning team/i);
  });
});

// ── Routed-tenant key namespacing (ADR-0067 / SC-001) ───────────────────────
//
// When the supervisor threads the resolved `Tenant.id` as `routedTenant`, it —
// NOT the DAG's owning `team` — is the authoritative tenant axis for EVERY Redis
// key the context produces, so cache/checkpoint keys share the SAME
// `fugue:<tenant>:` namespace as the token / HITL / run-lock stores (`host.ts`).
// A tenant whose `id` differs from a DAG's `team` must NOT split its keys across
// two namespaces. The `dag.team` derivation remains as a fallback for the
// single-tenant entrypoint that omits `routedTenant`.

describe("createNodeContextForDag — routed-tenant key namespacing (ADR-0067 / SC-001)", () => {
  const sharedWithStore = (store: Map<string, string>): SharedInfra => ({
    ...baseSharedInfra(),
    redis: createMockRedis(store).redis,
  });

  it("namespaces cache keys under `routedTenant` — never the DAG's owning team (id != team)", async () => {
    // DAG owned by team "eng"; worker routed for tenant "acme-prod" (id != team).
    const store = new Map<string, string>();
    const routed = mkTenant("acme-prod");
    const dag = makeDag(); // team: "eng"
    const { ctx } = await createNodeContextForDag(
      sharedWithStore(store),
      dag,
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
      { routedTenant: routed },
    );

    const writeResult = await ctx.cache.set("k", { v: 1 });
    expect(writeResult.ok).toBe(true);

    // The exact key is under the routed tenant; nothing leaks under the team.
    expect(store.has(buildCacheKey(routed, dag.id, "k"))).toBe(true);
    expect([...store.keys()].every((key) => key.startsWith(`fugue:${routed}:`))).toBe(true);
    expect([...store.keys()].some((key) => key.startsWith("fugue:eng:"))).toBe(false);
  });

  it("keeps the idempotency keys of tenants that share a DAG apart, and a run's own the same on resume", async () => {
    const namespaceFor = async (tenant: string) =>
      (await createNodeContextForDag(
        baseSharedInfra(),
        makeDag(),
        testRunId,
        new AbortController().signal,
        UNBROKERED_AUTHORITY,
        { routedTenant: mkTenant(tenant) },
      )).ctx.idempotencyNamespace;

    expect(await namespaceFor("acme-prod")).toBe("acme-prod");
    expect(await namespaceFor("acme-prod")).toBe(await namespaceFor("acme-prod"));
    expect(await namespaceFor("globex")).not.toBe(await namespaceFor("acme-prod"));
  });

  it("falls back to the `dag.team` derivation when `routedTenant` is omitted (single-tenant path)", async () => {
    const store = new Map<string, string>();
    const dag = makeDag(); // team: "eng"
    const { ctx } = await createNodeContextForDag(
      sharedWithStore(store),
      dag,
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
    );

    await ctx.cache.set("k", { v: 1 });
    expect([...store.keys()].some((key) => key.startsWith("fugue:eng:"))).toBe(true);
  });
});

// ── Static client wiring (SC-005 zero-regression) ───────────────────────────

describe("createNodeContextForDag — static client wiring (SC-005)", () => {
  // Regression proof for the base-context wiring: the boot-scoped static client
  // must be reachable on the NodeContext BYTE-IDENTICAL to what `extractClients`
  // produces — the SAME reference, not a copy. Per-node minting layers OVER this
  // base; the static client itself is never copied (FR-203 / SC-005).
  it("exposes the exact same capability client reference the handle wired in (byte-identical)", async () => {
    const httpHandle = createHttpCapability();
    const shared = baseSharedInfra([httpHandle]);

    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag(),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
    );

    // `extractClients([httpHandle]).http === httpHandle.client` — the factory
    // wires that exact reference onto the base NodeContext unchanged.
    expect(ctx.http).toBe(httpHandle.client);
  });
});

// ── Metered-LLM wiring (review gap: factory wraps shared.llm + threads budget) ─

describe("createNodeContextForDag — metered LLM wiring (FR-001/FR-101..106)", () => {
  /** A fake inner LlmClient reporting fixed usage per call — call-recording, no mocks. */
  const sharedWithLlm = (llm: LlmClient): SharedInfra => ({ ...baseSharedInfra(), llm });


  it("wraps the shared LLM client — ctx.llm is the metered decorator, NOT the shared reference", async () => {
    const { llm } = fakeLlm(10, 5);
    const shared = sharedWithLlm(llm);

    const { ctx } = await createTestContext({ shared });

    // If the factory ever stops wrapping (handing the shared client through
    // unmetered), this reference check is the loudest possible regression guard.
    expect(ctx.llm).not.toBe(shared.llm);
    expect(ctx.llm).not.toBeNull();
  });

  it("threads dag.config.llmBudgetTokens into the decorator: a tiny budget refuses the SECOND call with llm-budget-exceeded", async () => {
    const { llm, calls } = fakeLlm(10, 5); // 15 tokens/call
    const shared = sharedWithLlm(llm);
    const dag = makeDag({ llmBudgetTokens: 1 }); // budget 1: call 1 is the single overshoot

    const { ctx } = await createTestContext({ shared, dag });
    if (ctx.llm === null) throw new Error("expected wired llm");

    const r1 = await ctx.llm.sendStructured(structuredReq()); // 0 < 1 → allowed, settles 15
    const r2 = await ctx.llm.sendStructured(structuredReq()); // 15 >= 1 → refused pre-call

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.kind).toBe("llm-budget-exceeded");
      if (r2.error.kind === "llm-budget-exceeded") {
        expect(r2.error.cause.ceiling).toEqual({ kind: "tokens", limit: 1 }); // the dag.config value
        expect(r2.error.cause.basis).toBe("settled");
        expect(observedOf(r2.error.cause)).toBe(15); // settled tokens from call 1
        expect(r2.error.runId).toBe(testRunId);
      }
    }
    // The refused call never reached the inner client (no network round trip).
    expect(calls.length).toBe(1);
  });

  it("threads dag.config.llmBudget.usd into the decorator: a dollar ceiling refuses on COST", async () => {
    // The legacy `llmBudgetTokens` scalar is covered above. This is the axis F3
    // actually added, and the seam it crosses is the one nothing else pins:
    // `ceilingsOf` is unit-tested and `createMeteredLlm` is unit-tested with
    // hand-built ceilings, but only this proves that what an operator writes in
    // `fugue.yaml` is what the decorator ends up enforcing.
    //
    // 400k prompt tokens on gpt-4o = $1.00. Budget $1.50: call 1 settles at
    // $1.00, call 2 is the single overshoot at $2.00, call 3 is refused.
    const { llm, calls } = fakeLlm(400_000, 0);
    const shared = sharedWithLlm(llm);
    const dag = makeDag({ llmBudget: { usd: 1.5 } });

    const { ctx } = await createTestContext({ shared, dag });
    if (ctx.llm === null) throw new Error("expected wired llm");

    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    const refused = await ctx.llm.sendStructured(pricedReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.ceiling.kind).toBe("usd");
      expect(refused.error.cause.ceiling.limit).toBe(usdToMicros(1.5));
      expect(observedOf(refused.error.cause)).toBe(usdToMicros(2));
    } else {
      throw new Error("expected a usd budget refusal");
    }
    expect(calls.length).toBe(2); // the refused call never reached the client
  });

  it("threads dag.config.llmBudget.calls: a call ceiling refuses on ROUND TRIPS, not size", async () => {
    // The cheap circuit-breaker axis. Two tiny calls trip it where neither a
    // token nor a dollar ceiling would notice.
    const { llm, calls } = fakeLlm(1, 1);
    const shared = sharedWithLlm(llm);
    const dag = makeDag({ llmBudget: { calls: 2 } });

    const { ctx } = await createTestContext({ shared, dag });
    if (ctx.llm === null) throw new Error("expected wired llm");

    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    const refused = await ctx.llm.sendStructured(pricedReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.ceiling.kind).toBe("calls");
    } else {
      throw new Error("expected a calls budget refusal");
    }
    expect(calls.length).toBe(2);
  });

  it("takes the TIGHTER limit when both the legacy scalar and the block declare tokens", async () => {
    // `ceilings()` collapses duplicate axes to their minimum, so the two
    // spellings compose rather than one winning by declaration order. Pinned
    // through the factory because that is where both reach the same value.
    const { llm, calls } = fakeLlm(10, 5); // 15 tokens/call
    const shared = sharedWithLlm(llm);
    const dag = makeDag({ llmBudgetTokens: 100_000, llmBudget: { tokens: 1 } });

    const { ctx } = await createTestContext({ shared, dag });
    if (ctx.llm === null) throw new Error("expected wired llm");

    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true); // the overshoot
    const refused = await ctx.llm.sendStructured(structuredReq());
    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.ceiling).toEqual({ kind: "tokens", limit: 1 });
    } else {
      throw new Error("expected a tokens budget refusal");
    }
    expect(calls.length).toBe(1);
  });

  it("with llmBudgetTokens unset, the decorator meters but never refuses (FR-106) — budget comes ONLY from dag.config", async () => {
    const { llm, calls } = fakeLlm(1_000_000, 0);
    const shared = sharedWithLlm(llm);

    const { ctx } = await createTestContext({ shared });
    if (ctx.llm === null) throw new Error("expected wired llm");

    for (let i = 0; i < 3; i++) {
      expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    }
    expect(calls.length).toBe(3); // all delegated — no budget, no refusal
  });
});

describe("createNodeContextForDag — one authority across main/judge/custom LLM clients", () => {
  it("accumulates every marked client into one budget view and one ceiling", async () => {
    const main = fakeLlm(10, 5);
    const judge = fakeLlm(10, 5);
    const critic = fakeLlm(10, 5);
    const captured = collectLogs();
    const shared: SharedInfra = {
      ...baseSharedInfra([
        {
          name: "judgeLlm",
          client: judge.llm,
          clientKind: "llm",
          pricingModel: { kind: "request" },
        },
        {
          name: "criticLlm",
          client: critic.llm,
          clientKind: "llm",
          pricingModel: { kind: "request" },
        },
      ]),
      llm: main.llm,
      logger: captured.logger,
    };
    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag({ llmBudgetTokens: 45 }),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
    );
    if (ctx.llm === null || ctx.judgeLlm === null || ctx.budget === null) {
      throw new Error("expected all built-in clients");
    }
    const criticClient = (ctx as NodeContext & { readonly criticLlm: LlmClient }).criticLlm;

    expect(ctx.judgeLlm).not.toBe(judge.llm);
    expect(criticClient).not.toBe(critic.llm);
    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    expect((await ctx.judgeLlm.sendStructured(structuredReq())).ok).toBe(true);
    expect((await criticClient.sendStructured(structuredReq())).ok).toBe(true);
    expect(ctx.budget.spent().tokens).toBe(45);
    expect(ctx.budget.remaining()).toEqual({
      kind: "budgeted",
      basis: "projected",
      headroom: [{
        kind: "available",
        unit: "tokens",
        ceiling: { kind: "tokens", limit: 45 },
        amount: 0,
      }],
    });

    const refused = await ctx.llm.sendStructured(structuredReq());
    expect(refused.ok).toBe(false);
    expect(main.calls).toHaveLength(1);
    expect(judge.calls).toHaveLength(1);
    expect(critic.calls).toHaveLength(1);
    expect(
      captured.logs
        .filter((line) => line.msg === "llm.metered")
        .map((line) => line.data?.clientKey),
    ).toEqual(["llm", "judgeLlm", "criticLlm"]);
  });

  it("interprets an augmented alias through the metered surface and enforces the shared gate", async () => {
    let providerCalls = 0;
    let bootAliasCalls = 0;
    const augmented: AugmentedLlmClient = {
      sendStructured: async <O>(): Promise<Result<LlmResponse<O>, FrameworkError>> => {
        providerCalls += 1;
        return ok({ output: {} as O, ...tokensOnly(3, 2), rawText: "" });
      },
      sendWithTools: async <O>(): Promise<Result<LlmResponse<O>, FrameworkError>> => {
        providerCalls += 1;
        return ok({ output: {} as O, ...tokensOnly(3, 2), rawText: "" });
      },
      // This boot-scoped self-call is exactly what a transparent target-bound
      // Proxy failed to intercept. The run facade below must not expose it.
      sendAlias(req) {
        bootAliasCalls += 1;
        return this.sendStructured(req);
      },
    };
    const shared = baseSharedInfra([{
      name: "augmentedLlm",
      client: augmented,
      clientKind: "llm",
      pricingModel: { kind: "request" },
      runScopedOperations: { sendAlias: "sendStructured" },
    }]);
    const captured = collectLogs();
    const { ctx } = await createTestContext({
      shared: { ...shared, logger: captured.logger },
      dag: makeDag({ llmBudget: { tokens: 5 } }),
    });
    const runClient = (ctx as NodeContext & { readonly augmentedLlm: AugmentedLlmClient })
      .augmentedLlm;

    expect(runClient).not.toBe(augmented);
    expect((await runClient.sendAlias(structuredReq())).ok).toBe(true);
    const refused = await runClient.sendAlias(structuredReq());
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("llm-budget-exceeded");
    expect(providerCalls).toBe(1);
    expect(bootAliasCalls).toBe(0);
    expect(ctx.budget?.spent().tokens).toBe(5);
    expect(
      captured.logs.filter((line) => line.msg === "llm.metered")[0]?.data?.["clientKey"],
    ).toBe("augmentedLlm");
  });

  it("meters a broker-delivered custom LLM through the same authority and ledger", async () => {
    const brokerLlm = fakeLlm(2, 1);
    const ledger = createInMemorySpendLedger();
    const built = await createTestContext({
      shared: { ...baseSharedInfra(), spendLedger: ledger },
      dag: makeDag({ llmBudget: { calls: 1 } }),
    });
    const decorated = built.meterMintedLlm(
      "criticLlm",
      {
        clientKind: "llm",
        client: brokerLlm.llm,
        pricingModel: { kind: "request" },
        runScopedOperations: {},
      },
      testNodeId,
    );
    if (!decorated.ok) throw new Error("expected broker LLM decoration");

    expect((await decorated.value.sendStructured(structuredReq())).ok).toBe(true);
    const refused = await decorated.value.sendStructured(structuredReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("llm-budget-exceeded");
    expect(brokerLlm.calls).toHaveLength(1);
    const stored = await ledger.read(testRunId);
    expect(stored.ok && stored.value.calls).toBe(1);
  });

  // The other half of the contract pinned in `metered-llm.test.ts`: a malformed
  // pricing model makes `createMeteredLlm` THROW, and `meterMintedLlm` must turn
  // that into a typed `validation` error so a hostile or buggy broker fails the
  // node closed instead of crashing the run.
  it("converts a malformed broker pricing model into a typed validation error", async () => {
    const brokerLlm = fakeLlm(2, 1);
    const built = await createTestContext({
      shared: baseSharedInfra(),
      dag: makeDag({ llmBudget: { calls: 1 } }),
    });

    for (const pricingModel of [
      { kind: "per-token" },
      { kind: "fixed" },
      { kind: "fixed", model: "" },
      null,
    ]) {
      const decorated = built.meterMintedLlm(
        "criticLlm",
        {
          clientKind: "llm",
          client: brokerLlm.llm,
          pricingModel: pricingModel as never,
          runScopedOperations: {},
        },
        testNodeId,
      );

      expect(decorated.ok).toBe(false);
      if (!decorated.ok) {
        expect(decorated.error.kind).toBe("validation");
        if (decorated.error.kind === "validation") {
          expect(decorated.error.nodeId).toBe(testNodeId);
          expect(decorated.error.message).toContain(
            "broker-delivered LLM capability 'criticLlm' could not be metered",
          );
        }
      }
    }
    // Refused before the provider was ever reached.
    expect(brokerLlm.calls).toHaveLength(0);
  });

  it("rehydrates a main+judge total from a fresh file ledger/context and refuses the next call", async () => {
    const root = mkdtempSync(join(tmpdir(), "fugue-context-file-ledger-"));
    try {
      const fileLedger = createFileSpendLedger(root);
      if (!fileLedger.ok) throw new Error("expected file ledger");
      const main = fakeLlm(10, 5);
      const judge = fakeLlm(10, 5);
      const shared: SharedInfra = {
        ...baseSharedInfra([{
          name: "judgeLlm",
          client: judge.llm,
          clientKind: "llm",
          pricingModel: { kind: "request" },
        }]),
        llm: main.llm,
        spendLedger: fileLedger.value,
      };
      const dag = makeDag({ llmBudgetTokens: 30 });
      const first = await createNodeContextForDag(
        shared,
        dag,
        testRunId,
        new AbortController().signal,
        UNBROKERED_AUTHORITY,
      );
      if (first.ctx.llm === null || first.ctx.judgeLlm === null) throw new Error("expected LLMs");
      expect((await first.ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
      expect((await first.ctx.judgeLlm.sendStructured(structuredReq())).ok).toBe(true);

      const freshLedger = createFileSpendLedger(root);
      if (!freshLedger.ok) throw new Error("expected fresh file ledger");
      const resumed = await createNodeContextForDag(
        { ...shared, spendLedger: freshLedger.value },
        dag,
        testRunId,
        new AbortController().signal,
        UNBROKERED_AUTHORITY,
      );
      if (resumed.ctx.llm === null || resumed.ctx.budget === null) throw new Error("expected context");
      expect(resumed.ctx.budget.spent().tokens).toBe(30);
      expect((await resumed.ctx.llm.sendStructured(structuredReq())).ok).toBe(false);
      expect(main.calls).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("always injects an unbudgeted read view when no ceilings are declared", async () => {
    const main = fakeLlm(2, 1);
    const { ctx } = await createNodeContextForDag(
      { ...baseSharedInfra(), llm: main.llm },
      makeDag(),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
    );
    if (ctx.llm === null || ctx.budget === null) throw new Error("expected metered context");
    expect(ctx.budget.remaining()).toEqual({ kind: "unbudgeted" });
    await ctx.llm.sendStructured(structuredReq());
    expect(ctx.budget.spent().tokens).toBe(3);
  });
});

// ── The run's authority is handed through by identity (AS-039, CT-4) ─────────
//
// The factory no longer derives an origin from the caller: who a node acts as
// is the run-authority lifecycle's decision (its handle carries `originOf` the
// bracket's authority). The context the factory builds hands that authority
// through unchanged, reads no agent client map, and has no slot for a user
// credential.

/** A realm user's run on an unbrokered host: the initiator is attribution only. */
const USER_AUTHORITY: RunAuthority = {
  kind: "unbrokered",
  principal: { kind: "user", initiator: { realmSub: "user-xyz" as RealmSubject, entra: USER_ENTRA } },
  access: unbrokeredAccessOf([]),
};

describe("createNodeContextForDag — the run's authority, handed through by identity (AS-039)", () => {
  for (const [name, authority] of [["the admin's agent-principal", UNBROKERED_AUTHORITY], ["a realm user's", USER_AUTHORITY]] as const) {
    it(`AS-039: ${name} authority reaches the context as the very same value`, async () => {
      const built = await createTestContext({ authority });
      expect(built.authority).toBe(authority);
      expect(built.ctx.runId).toBe(testRunId);
    });
  }

  it("AS-039: an unmapped DAG builds its context: nothing at context build consults the agent client map", async () => {
    const unmapped = { ...makeDag(), id: dagId("unmapped-dag") };
    const built = await createTestContext({ dag: unmapped, authority: USER_AUTHORITY });
    expect(built.authority).toBe(USER_AUTHORITY);
    expect(built.ctx.dagId).toBe(dagId("unmapped-dag"));
  });

  it("the run context is exactly the base context, the authority and the LLM meter: no origin and no slot for a user credential", async () => {
    const context = await createTestContext({ authority: USER_AUTHORITY });
    expect(Object.keys(context).sort()).toEqual(["authority", "ctx", "meterMintedLlm"]);
  });

  it("the factory's options are tenant and retention: no agent client map, no minting flag, no subject-token sink", () => {
    // `Required<…>` makes the compiler list every option: a re-added field
    // fails to typecheck here until the literal names it.
    const options: Required<CreateNodeContextOptions> = {
      routedTenant: testTenant,
      resumableRunTtlSec: 1,
    };
    expect(Object.keys(options).sort()).toEqual(["resumableRunTtlSec", "routedTenant"]);
  });
});

// ── Durability across execution slices (FR-B-006 / FR-B-007) ────────────────
//
// The hole this closes: `createNodeContextForDag` is called ONCE PER EXECUTION
// SLICE by the HITL run executor, and the meter it builds starts empty. Before
// the ledger, a run that parked for a human decision and resumed came back with
// its budget refilled — five parks, six budgets.
//
// Every case below drives the REAL factory twice against ONE ledger, which is
// exactly the shape of a park/resume. The first of them fails on a build
// without the ledger.
describe("createNodeContextForDag — spend survives a park/resume (FR-B-006)", () => {
  const sharedWith = (llm: LlmClient, ledger: SpendLedgerPort): SharedInfra => ({
    ...baseSharedInfra(),
    llm,
    spendLedger: ledger,
  });

  const ledgerFailureFixture = (behavior: {
    readonly read?: SpendLedgerPort["read"];
    readonly add?: SpendLedgerPort["add"];
  }): SpendLedgerPort => ({
    metadata: memoryLedgerMetadata,
    read: behavior.read ?? (async () => ok(NO_SPEND)),
    add: behavior.add ?? (async () => ok(undefined)),
  });

  const sliceFor = async (shared: SharedInfra, dag: RegisteredDag) => {
    const { ctx } = await createNodeContextForDag(
      shared, dag, testRunId, new AbortController().signal, UNBROKERED_AUTHORITY,
    );
    if (ctx.llm === null) throw new Error("expected wired llm");
    return ctx.llm;
  };

  it("does NOT refill the budget when a run resumes in a new slice", async () => {
    // 15 tokens/call, budget 40. Slice 1 admits three calls (0, 15, 30) and the
    // third settles at 45. Slice 2 must start from 45 — already over — and
    // refuse immediately. Without the ledger it would start from 0 and admit
    // three more.
    const ledger = createInMemorySpendLedger();
    const { llm, calls } = fakeLlm(10, 5);
    const shared = sharedWith(llm, ledger);
    const dag = makeDag({ llmBudget: { tokens: 40 } });

    const first = await sliceFor(shared, dag);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true); // the overshoot
    expect((await first.sendStructured(structuredReq())).ok).toBe(false);
    expect(calls.length).toBe(3);

    // ── the run parks here, and resumes into a FRESH NodeContext ──
    const second = await sliceFor(shared, dag);
    const refused = await second.sendStructured(structuredReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.basis).toBe("settled");
      expect(observedOf(refused.error.cause)).toBe(45); // carried across the slice
    } else {
      throw new Error("expected the resumed slice to refuse");
    }
    expect(calls.length).toBe(3); // the resumed slice reached the provider zero times
  });

  it("carries a partly-spent budget across a resume without refusing early", async () => {
    // The other direction: durability must not make a resumed slice refuse a
    // run that still has headroom.
    const ledger = createInMemorySpendLedger();
    const { llm, calls } = fakeLlm(10, 5);
    const shared = sharedWith(llm, ledger);
    const dag = makeDag({ llmBudget: { tokens: 1000 } });

    const first = await sliceFor(shared, dag);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);

    const second = await sliceFor(shared, dag);
    expect((await second.sendStructured(structuredReq())).ok).toBe(true);
    expect(calls.length).toBe(2);

    const carried = await ledger.read(testRunId);
    expect(carried.ok).toBe(true);
    if (!carried.ok) return;
    expect(carried.value.tokens).toBe(30); // both slices, one ledger
    expect(carried.value.calls).toBe(2);
  });

  it("records a FAILED call's burned tokens durably too", async () => {
    // Otherwise a crash-looping run could bypass its budget by never settling
    // a successful call.
    const ledger = createInMemorySpendLedger();
    const failing: LlmClient = {
      sendStructured: async () =>
        err({ kind: "node-crash", nodeId: testNodeId, message: "boom", retriability: "non-retriable", usage: tokensOnly(600, 0) }),
      sendWithTools: async () =>
        err({ kind: "node-crash", nodeId: testNodeId, message: "boom", retriability: "non-retriable", usage: tokensOnly(600, 0) }),
    } as unknown as LlmClient;
    const shared = sharedWith(failing, ledger);

    const first = await sliceFor(shared, makeDag({ llmBudget: { tokens: 500 } }));
    expect((await first.sendStructured(structuredReq())).ok).toBe(false);

    const carried = await ledger.read(testRunId);
    expect(carried.ok).toBe(true);
    if (!carried.ok) return;
    expect(carried.value.tokens).toBe(600);
  });

  it("REFUSES the slice when a BUDGETED run's ledger cannot be read (FR-B-007)", async () => {
    // An unreadable ledger is indistinguishable from a spent one. Assuming zero
    // would be the refill bug, deliberately reintroduced.
    const broken = ledgerFailureFixture({
      read: async () => err({ kind: "redis-unavailable", operation: "spend-ledger read" }),
    });
    const { llm } = fakeLlm(10, 5);
    const shared = sharedWith(llm, broken);

    await expect(
      sliceFor(shared, makeDag({ llmBudget: { tokens: 1000 } })),
    ).rejects.toThrow(/could not be read/);
  });

  it("REFUSES a BUDGETED slice when the ledger rejects across its Result boundary", async () => {
    const rejecting = ledgerFailureFixture({
      read: async () => { throw new Error("ledger transport rejected"); },
    });
    const { llm } = fakeLlm(10, 5);

    await expect(
      sliceFor(sharedWith(llm, rejecting), makeDag({ llmBudget: { tokens: 1000 } })),
    ).rejects.toThrow(/SpendLedgerPort\.read threw.*ledger transport rejected/);
  });

  it("refuses forged negative hydrated spend before budget arithmetic", async () => {
    const forged = ledgerFailureFixture({
      read: async () => ok({
        usage: "known",
        tokens: -100,
        calls: -1,
        usd: { kind: "priced", micros: -50 },
      } as never),
    });
    const { llm } = fakeLlm(10, 5);

    await expect(
      sliceFor(sharedWith(llm, forged), makeDag({ llmBudget: { tokens: 1000 } })),
    ).rejects.toThrow(/returned invalid Spend.*non-negative safe integer/);
  });

  it("RUNS an UNBUDGETED run whose ledger cannot be read", async () => {
    // There is no ceiling to protect, so failing the slice would turn a
    // metering outage into an availability outage. Metering degrades; the run
    // proceeds.
    const broken = ledgerFailureFixture({
      read: async () => err({ kind: "redis-unavailable", operation: "spend-ledger read" }),
    });
    const { llm, calls } = fakeLlm(10, 5);
    const captured = collectLogs();
    const shared = { ...sharedWith(llm, broken), logger: captured.logger };

    const slice = await sliceFor(shared, makeDag());
    expect((await slice.sendStructured(structuredReq())).ok).toBe(true);

    // Degrading is not the same as staying quiet. This is the fail-OPEN branch
    // of FR-B-007, and it was the last diagnostic in this feature that nothing
    // asserted — a future refactor could have dropped it silently.
    const warned = captured.logs.find((l) => l.msg.includes("Spend ledger unreadable"));
    expect(warned).toBeDefined();
    expect(warned?.level).toBe("warn");
    expect(warned?.data?.["runId"]).toBe(testRunId as string);
    expect(String(warned?.data?.["error"] ?? "")).toContain("spend-ledger read");
    expect(calls.length).toBe(1);
  });

  it("RUNS an UNBUDGETED slice when the ledger rejects and reports metering-from-zero", async () => {
    const rejecting = ledgerFailureFixture({
      read: async () => { throw new Error("ledger transport rejected"); },
    });
    const { llm, calls } = fakeLlm(10, 5);
    const captured = collectLogs();
    const shared = { ...sharedWith(llm, rejecting), logger: captured.logger };

    const slice = await sliceFor(shared, makeDag());
    expect((await slice.sendStructured(structuredReq())).ok).toBe(true);
    expect(calls).toHaveLength(1);

    const warned = captured.logs.find((line) => line.msg.includes("Spend ledger unreadable"));
    expect(warned?.level).toBe("warn");
    expect(String(warned?.data?.["error"] ?? "")).toContain("SpendLedgerPort.read threw");
    expect(String(warned?.data?.["error"] ?? "")).toContain("ledger transport rejected");
  });

  it("fails a budgeted call non-retriably when the ledger append is not acknowledged", async () => {
    // Provider spend happened, but a resumable budget cannot continue from a
    // stale durable total. The slice stops without retrying the additive write.
    const writeOnlyFailure = ledgerFailureFixture({
      add: async () => err({ kind: "redis-unavailable", operation: "spend-ledger add" }),
    });
    const { llm, calls } = fakeLlm(10, 5);
    const shared = sharedWith(llm, writeOnlyFailure);

    const slice = await sliceFor(shared, makeDag({ llmBudget: { tokens: 1000 } }));
    const result = await slice.sendStructured(structuredReq());
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "node-crash") throw new Error("expected node-crash");
    expect(result.error.retriability).toBe("non-retriable");
    expect(calls.length).toBe(1);
  });
});

// ── Spend-ledger backend authority and fallback invariants ──────────────────
//
// An explicitly injected authoritative ledger is never displaced. Stock memory
// wiring selects Redis when its complete append surface is available; otherwise
// it remains an honest process-local fallback and emits the durability loss.
describe("createNodeContextForDag — which spend ledger a run actually gets", () => {
  /**
   * A `RedisPort` that CAN back the ledger. The default `createMockRedis`
   * deliberately cannot, so the two fixtures together cover both branches.
   */
  const capableRedis = () => {
    const hashes = new Map<string, Map<string, string>>();
    const seen: string[] = [];
    const commits: Array<{
      readonly checkpointKey: string;
      readonly spendKey: string;
      readonly checkpointTtlSec: number;
      readonly spendTtlSec: number;
    }> = [];
    const { redis: base, calls } = createMockRedis();
    const redis = {
      ...base,
      hGetAll: async (key: string) => ok(Object.fromEntries(hashes.get(key) ?? new Map())),
      commitCheckpointAndRetainSpend: async (commit) => {
        commits.push({
          checkpointKey: commit.checkpointKey,
          spendKey: commit.spendKey,
          checkpointTtlSec: commit.checkpointTtlSec,
          spendTtlSec: commit.spendTtlSec,
        });
        return base.set(
          commit.checkpointKey,
          commit.checkpointValue,
          { expiresInSec: commit.checkpointTtlSec },
        );
      },
      appendSpend: async (append: RedisSpendAppend) => {
        seen.push(append.key);
        applyRedisSpendAppend(hashes, append);
        return ok(undefined);
      },
    } as unknown as RedisPort;
    return { redis, hashes, seen, commits, calls };
  };

  const sharedWithRedis = (llm: LlmClient, redis: RedisPort, logger: LogPort): SharedInfra => ({
    ...baseSharedInfra(),
    llm,
    redis,
    logger,
  });

  it("DOWNGRADES loudly when the Redis adapter cannot back the ledger", async () => {
    // A durability downgrade is observable through exactly one asserted error log.
    const { llm } = fakeLlm(10, 5);
    const captured = collectLogs();
    // `hGetAll` is stripped DELIBERATELY. The shared fake grew it when the
    // checkpointer capability landed, and this test is about the downgrade
    // message naming every primitive the ledger needs — so the port must be
    // missing them by construction here, not by whatever the shared fake
    // happens to omit this month.
    const { hGetAll: _noHash, ...ledgerIncapable } = createMockRedis().redis;
    const shared = sharedWithRedis(llm, ledgerIncapable, captured.logger);

    await createNodeContextForDag(
      shared, makeDag(), testRunId, new AbortController().signal, UNBROKERED_AUTHORITY,
    );

    const line = captured.logs.find((l) => l.msg.includes("Spend ledger is NOT durable"));
    expect(line).toBeDefined();
    expect(line?.level).toBe("error");
    const reason = String(line?.data?.["reason"] ?? "");
    for (const primitive of [
      "hGetAll",
      "appendSpend",
      "commitCheckpointAndRetainSpend",
    ]) {
      expect(reason).toContain(primitive);
    }
    expect(String(line?.data?.["consequence"] ?? "")).toContain("restart");
    expect(line?.data?.["dagId"]).toBe(testDagId as string);
  });

  it("keeps an explicitly injected file ledger authoritative even when Redis is capable", async () => {
    const root = mkdtempSync(join(tmpdir(), "fugue-authoritative-file-ledger-"));
    try {
      const fileLedger = createFileSpendLedger(root);
      if (!fileLedger.ok) throw new Error("expected file ledger");
      const { llm } = fakeLlm(10, 5);
      const captured = collectLogs();
      const capable = capableRedis();
      const shared: SharedInfra = {
        ...sharedWithRedis(llm, capable.redis, captured.logger),
        spendLedger: fileLedger.value,
      };

      const { ctx } = await createNodeContextForDag(
        shared, makeDag(), testRunId, new AbortController().signal, UNBROKERED_AUTHORITY,
      );
      if (ctx.llm === null) throw new Error("expected wired llm");
      expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);

      expect(capable.seen).toHaveLength(0);
      expect(captured.logs.some((line) => line.msg.includes("NOT durable"))).toBe(false);
      const recorded = await fileLedger.value.read(testRunId);
      expect(recorded.ok).toBe(true);
      if (recorded.ok) expect(recorded.value.tokens).toBe(15);
      expect(fileLedger.value.metadata).toEqual({
        role: "authoritative",
        backend: "file",
        durability: "restart",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the REDIS-backed ledger when the adapter offers the primitives", async () => {
    // The `ok` branch, previously reached by no test anywhere. Asserting the
    // spend lands in Redis also proves the tenant/dag namespace was threaded
    // correctly into `createRedisSpendLedger` — a swapped argument there would
    // be invisible to every other test in this file.
    const { llm } = fakeLlm(10, 5);
    const captured = collectLogs();
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, captured.logger);

    const { ctx } = await createNodeContextForDag(
      shared, makeDag(), testRunId, new AbortController().signal, UNBROKERED_AUTHORITY,
    );
    if (ctx.llm === null) throw new Error("expected wired llm");
    await ctx.llm.sendStructured(structuredReq());

    expect(captured.logs.some((l) => l.msg.includes("NOT durable"))).toBe(false);
    // The spend reached REDIS, not the SharedInfra fallback.
    expect(capable.seen.length).toBeGreaterThan(0);
    for (const key of capable.seen) {
      expect(key.startsWith("fugue:eng:test-dag:")).toBe(true);
      expect(key.endsWith("$spend")).toBe(true);
    }
    // And NOT the fallback: an in-memory ledger's `read` never errs, so
    // asserting `.ok` here would have been vacuous. What distinguishes the two
    // backends is the VALUE — the fallback must still hold NO_SPEND, because
    // every append went to Redis.
    const fallback = await shared.spendLedger.read(testRunId);
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.value).toEqual(NO_SPEND);
  });

  it.each([
    ["root", undefined, "fugue:eng:test-dag:run-001:node-a"],
    ["mapped", { mapNodeId: makeNodeId("fan"), index: mapIndex(2), executionEpoch: freshnessExecutionEpoch(3) }, "fugue:eng:test-dag:run-001:fan@node-a@2@3"],
  ] as const)("refuses wrong-run %s writes before checkpoint/spend commit or retention", async (_label, scope, expectedKey) => {
    const capable = capableRedis();
    const { llm } = fakeLlm(10, 5);
    const { ctx } = await createNodeContextForDag(
      sharedWithRedis(llm, capable.redis, collectLogs().logger),
      makeDag({ checkpointTtlMs: 9_000 }),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
      { resumableRunTtlSec: 60 },
    );
    if (ctx.checkpointWriter === null || ctx.llm === null) throw new Error("expected wired writer and LLM");
    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    const priorSpend = structuredClone(capable.hashes);
    const priorAppends = [...capable.seen];

    await expect(ctx.checkpointWriter.write(makeRunId("run-other"), testNodeId, { output: "wrong" }, scope))
      .rejects.toThrow("checkpoint writer is scoped to run run-001 and was asked for run-other");
    expect(capable.commits).toEqual([]);
    expect(capable.calls).toEqual([]);
    expect(capable.hashes).toEqual(priorSpend);
    expect(capable.seen).toEqual(priorAppends);
    expect(await capable.redis.get(expectedKey)).toEqual(ok(null));

    await ctx.checkpointWriter.write(testRunId, testNodeId, { output: "accepted" }, scope);
    expect(capable.commits).toEqual([{
      checkpointKey: expectedKey,
      spendKey: "fugue:eng:test-dag:run-001:$spend",
      checkpointTtlSec: 9,
      spendTtlSec: 60,
    }]);
    expect(await capable.redis.get(expectedKey)).toEqual(ok(JSON.stringify({ output: "accepted" })));
    expect(capable.hashes).toEqual(priorSpend);
    expect(capable.seen).toEqual(priorAppends);
  });

  it("retains spend for the resumable run TTL when it exceeds checkpoint TTL", async () => {
    const { llm } = fakeLlm(10, 5);
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, collectLogs().logger);
    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag({ checkpointTtlMs: 9_000 }),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
      { resumableRunTtlSec: 60 },
    );
    if (ctx.llm === null || ctx.checkpointWriter === null) {
      throw new Error("expected metered LLM and checkpoint writer");
    }

    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    await ctx.checkpointWriter.write(testRunId, testNodeId, { after: "llm" });

    expect(capable.commits).toEqual([{
      checkpointKey: buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId),
      spendKey: `fugue:${testTenant}:${testDagId}:${testRunId}:$spend`,
      checkpointTtlSec: 9,
      spendTtlSec: 60,
    }]);
  });

  // The retention floor is `max(checkpointTtlSec, resumableRunTtlSec ?? checkpointTtlSec)`.
  // The case above pins the direction where the resumable TTL wins. These two pin
  // the FLOOR itself: drop the `Math.max` and a resumed run's spend record can
  // expire before the checkpoint that resumes it, silently restarting budget
  // accounting from zero.
  it("floors spend retention at the checkpoint TTL when it exceeds the resumable run TTL", async () => {
    const { llm } = fakeLlm(10, 5);
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, collectLogs().logger);
    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag({ checkpointTtlMs: 90_000 }),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
      { resumableRunTtlSec: 30 },
    );
    if (ctx.llm === null || ctx.checkpointWriter === null) {
      throw new Error("expected metered LLM and checkpoint writer");
    }

    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    await ctx.checkpointWriter.write(testRunId, testNodeId, { after: "llm" });

    expect(capable.commits).toEqual([{
      checkpointKey: buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId),
      spendKey: `fugue:${testTenant}:${testDagId}:${testRunId}:$spend`,
      checkpointTtlSec: 90,
      // NOT 30: the shorter resumable TTL must not shorten spend retention.
      spendTtlSec: 90,
    }]);
  });

  it("retains spend for the checkpoint TTL when no resumable run TTL is configured", async () => {
    const { llm } = fakeLlm(10, 5);
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, collectLogs().logger);
    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag({ checkpointTtlMs: 45_000 }),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
      // resumableRunTtlSec omitted entirely — the `?? checkpointTtlSec` arm.
    );
    if (ctx.llm === null || ctx.checkpointWriter === null) {
      throw new Error("expected metered LLM and checkpoint writer");
    }

    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    await ctx.checkpointWriter.write(testRunId, testNodeId, { after: "llm" });

    expect(capable.commits).toEqual([{
      checkpointKey: buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId),
      spendKey: `fugue:${testTenant}:${testDagId}:${testRunId}:$spend`,
      checkpointTtlSec: 45,
      spendTtlSec: 45,
    }]);
  });

  it("writes checkpoints with a plain set, not the spend-retaining commit, when the DAG declares no checkpoint TTL", async () => {
    const { llm } = fakeLlm(10, 5);
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, collectLogs().logger);
    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag(),
      testRunId,
      new AbortController().signal,
      UNBROKERED_AUTHORITY,
      { resumableRunTtlSec: 60 },
    );
    if (ctx.checkpointWriter === null) throw new Error("expected checkpoint writer");

    await ctx.checkpointWriter.write(testRunId, testNodeId, { output: "no-ttl" });

    const checkpointKey = buildCheckpointKey(testTenant, testDagId, testRunId, testNodeId);
    expect(capable.commits).toEqual([]);
    expect(capable.calls).toContainEqual({ op: "set", key: checkpointKey });
    expect(await capable.redis.get(checkpointKey)).toEqual(ok(JSON.stringify({ output: "no-ttl" })));
  });

  it("hydrates a resumed slice from the REDIS ledger, not from zero", async () => {
    // The park/resume guarantee, over the durable backend rather than the
    // in-process stand-in the other durability tests use.
    const { llm, calls } = fakeLlm(10, 5); // 15 tokens/call
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, collectLogs().logger);
    const dag = makeDag({ llmBudget: { tokens: 40 } });

    const slice = async () => {
      const { ctx } = await createNodeContextForDag(
        shared, dag, testRunId, new AbortController().signal, UNBROKERED_AUTHORITY,
      );
      if (ctx.llm === null) throw new Error("expected wired llm");
      return ctx.llm;
    };

    const first = await slice();
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true); // 45, the overshoot
    expect(calls.length).toBe(3);

    const second = await slice();
    const refused = await second.sendStructured(structuredReq());
    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(observedOf(refused.error.cause)).toBe(45);
    } else {
      throw new Error("expected the resumed slice to refuse from Redis-held spend");
    }
    expect(calls.length).toBe(3);
  });

  // ── Atomic checkpoint+spend commit failure (round-13 A13) ──────────────────
  // Only the happy path and the plain `redis.set` failure path were covered.
  // The atomic commit is the path a Redis-backed ledger actually takes, and a
  // silently-swallowed failure there would let a run believe its checkpoint and
  // its spend retention were both persisted when neither was.

  it("surfaces an Err from the atomic commit as a checkpoint write failure", async () => {
    const { llm } = fakeLlm(10, 5);
    const capable = capableRedis();
    const failing = {
      ...capable.redis,
      commitCheckpointAndRetainSpend: async () =>
        err({ kind: "redis-unavailable" as const, operation: "SPEND-COMMIT" }),
    } as unknown as RedisPort;
    const shared = sharedWithRedis(llm, failing, collectLogs().logger);

    const { ctx } = await createNodeContextForDag(
      shared, makeDag({ checkpointTtlMs: 9_000 }), testRunId,
      new AbortController().signal, UNBROKERED_AUTHORITY,
      { resumableRunTtlSec: 60 },
    );
    if (ctx.checkpointWriter === null) throw new Error("expected checkpoint writer");

    await expect(ctx.checkpointWriter.write(testRunId, testNodeId, { after: "llm" }))
      .rejects.toThrow("Checkpoint persistence failed");
  });

  it("surfaces a THROWN atomic commit as a checkpoint write failure too", async () => {
    // A port that throws across the boundary rather than returning Err is the
    // same outcome to the caller: the checkpoint did not persist.
    const { llm } = fakeLlm(10, 5);
    const capable = capableRedis();
    const throwing = {
      ...capable.redis,
      commitCheckpointAndRetainSpend: async () => { throw new Error("connection reset"); },
    } as unknown as RedisPort;
    const shared = sharedWithRedis(llm, throwing, collectLogs().logger);

    const { ctx } = await createNodeContextForDag(
      shared, makeDag({ checkpointTtlMs: 9_000 }), testRunId,
      new AbortController().signal, UNBROKERED_AUTHORITY,
      { resumableRunTtlSec: 60 },
    );
    if (ctx.checkpointWriter === null) throw new Error("expected checkpoint writer");

    await expect(ctx.checkpointWriter.write(testRunId, testNodeId, { after: "llm" }))
      .rejects.toThrow("Checkpoint persistence failed");
  });
});

// ── Prompt resolution precedence (round-13 A14) ─────────────────────────────
// `promptAccess` is a three-way branch: a DAG's own prompts win, else the
// host-level shared prompts, else an empty accessor. Nothing read
// `ctx.prompts.get(...)`, so a flipped precedence would have silently served
// the wrong template to every node of a DAG that shipped its own.

describe("createNodeContextForDag — prompt precedence", () => {
  const sharedPrompts = { get: (name: string) => (name === "greet" ? "SHARED greet" : null) };

  const dagWithPrompts = (entries: ReadonlyArray<readonly [string, string]>): RegisteredDag => ({
    ...makeDag(),
    prompts: new Map(entries),
  });

  const promptsOf = async (dag: RegisteredDag, shared: SharedInfra) => {
    const { ctx } = await createNodeContextForDag(
      shared, dag, testRunId, new AbortController().signal, UNBROKERED_AUTHORITY,
    );
    if (ctx.prompts === null) throw new Error("expected a prompt accessor");
    return ctx.prompts;
  };

  it("serves the DAG's own prompt over a host-level one of the same name", async () => {
    const prompts = await promptsOf(
      dagWithPrompts([["greet", "DAG greet"]]),
      { ...baseSharedInfra(), prompts: sharedPrompts },
    );

    expect(prompts.get("greet")).toBe("DAG greet");
  });

  it("does NOT fall through to host prompts for a name the DAG omits", async () => {
    // Precedence is per-SOURCE, not per-name: a DAG that ships prompts owns the
    // whole namespace, so a host template cannot leak into it under a new name.
    const prompts = await promptsOf(
      dagWithPrompts([["greet", "DAG greet"]]),
      { ...baseSharedInfra(), prompts: sharedPrompts },
    );

    expect(prompts.get("farewell")).toBeNull();
  });

  it("falls back to host-level prompts when the DAG ships none", async () => {
    const prompts = await promptsOf(
      makeDag(),
      { ...baseSharedInfra(), prompts: sharedPrompts },
    );

    expect(prompts.get("greet")).toBe("SHARED greet");
    expect(prompts.get("missing")).toBeNull();
  });

  it("serves an empty accessor when neither the DAG nor the host has prompts", async () => {
    const prompts = await promptsOf(makeDag(), baseSharedInfra());

    expect(prompts.get("greet")).toBeNull();
  });
});

describe("createNodeContextForDag — observability", () => {
  it("hands every run the host's tracer, domain-event observer and content filter", async () => {
    const observer = new RecordingObserver();
    const shared: SharedInfra = { ...baseSharedInfra(), tracer: otelTracer, observer, contentFilter: piiScrubber };

    const { ctx } = await createTestContext({ shared });

    expect(ctx.tracer).toBe(otelTracer);
    expect(ctx.observer).toBe(observer);
    expect(ctx.contentFilter).toBe(piiScrubber);
  });
});
