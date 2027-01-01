/**
 * The tenant-scoped wakeup queue (ADR-0145, #229): the HITL wakeup trigger a
 * worker can run under its per-tenant Redis ACL. BullMQ runs Lua scripts and
 * writes `bull:*` keys, both denied by the ACL; this queue is a list and a
 * sorted set under `fugue:<tenant>:hitl:wakeup:<queue>:` driven with plain
 * commands.
 *
 * These tests run the real backend over an in-memory fake ioredis client that
 * implements only the commands the queue uses, so every command the backend
 * issues is visible: the queue must stay inside the ACL's allowed command set.
 * The real-server ACL test is `packages/host/src/__tests__/integration/wakeup-queue-redis-acl.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import type { Redis as IoRedis } from "ioredis";
import { GENESIS_TRANSITIONS, ok } from "@fuguejs/framework";
import type { JobLike, QueueBackend, QueueHandle, WorkerHandle } from "@fuguejs/framework";
import { tenantId } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import type { LogPort } from "../../../ports.js";
import {
  encodeWakeupEnvelope,
  nextAttemptOf,
  parseWakeupEnvelope,
  retryBackoffMs,
  wakeupQueueKeys,
} from "../redis-wakeup-envelope.js";
import type { WakeupEnvelope } from "../redis-wakeup-envelope.js";
import { createRedisWakeupBackend } from "../redis-wakeup-queue.js";
import type { WakeupTiming } from "../redis-wakeup-queue.js";

const tid = (raw: string): TenantId => {
  const r = tenantId(raw);
  if (!r.ok) throw new Error(`bad tenant ${raw}`);
  return r.value;
};

const TENANT = tid("acme");
const QUEUE = "fugue-acme-hitl-runs";
const KEYS = wakeupQueueKeys(TENANT, QUEUE);

const silentLogger: LogPort = { info: () => {}, warn: () => {}, error: () => {} };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (pred: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the wakeup queue");
    await sleep(2);
  }
};

// ── Exhaustive command surface the ACL allows ────────────────────────────────
// buildAclSpec grants `+@all` minus admin/dangerous/scripting and a handful of
// named commands; the queue may issue only these plain commands.
const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "watch", "unwatch", "zrangebyscore", "zadd", "zrem", "lpush", "rpush", "brpop", "del", "multi", "exec",
]);

// ── In-memory fake ioredis client ─────────────────────────────────────────────

interface FakeStore {
  readonly lists: Map<string, string[]>;
  readonly zsets: Map<string, Map<string, number>>;
  readonly versions: Map<string, number>;
  readonly waiters: Set<() => void>;
  readonly commands: string[];
  /** Test hook: runs inside ZRANGEBYSCORE, before the snapshot is taken. */
  onZrangebyscore?: (key: string) => void;
}

const createStore = (): FakeStore => ({
  lists: new Map(), zsets: new Map(), versions: new Map(), waiters: new Set(), commands: [],
});

const touch = (store: FakeStore, key: string): void => {
  store.versions.set(key, (store.versions.get(key) ?? 0) + 1);
  for (const wake of [...store.waiters]) wake();
};

const bump = (store: FakeStore, key: string): void => {
  store.versions.set(key, (store.versions.get(key) ?? 0) + 1);
};

const applyLpush = (store: FakeStore, key: string, values: readonly string[]): number => {
  const list = store.lists.get(key) ?? [];
  for (const value of values) list.unshift(value);
  store.lists.set(key, list);
  touch(store, key);
  return list.length;
};

const applyRpush = (store: FakeStore, key: string, values: readonly string[]): number => {
  const list = store.lists.get(key) ?? [];
  list.push(...values);
  store.lists.set(key, list);
  touch(store, key);
  return list.length;
};

const applyZadd = (store: FakeStore, key: string, score: number, member: string): number => {
  const zset = store.zsets.get(key) ?? new Map<string, number>();
  const added = zset.has(member) ? 0 : 1;
  zset.set(member, score);
  store.zsets.set(key, zset);
  touch(store, key);
  return added;
};

const applyZrem = (store: FakeStore, key: string, members: readonly string[]): number => {
  const zset = store.zsets.get(key);
  if (zset === undefined) return 0;
  let removed = 0;
  for (const member of members) {
    if (zset.delete(member)) removed += 1;
  }
  if (zset.size === 0) store.zsets.delete(key);
  touch(store, key);
  return removed;
};

const applyDel = (store: FakeStore, keys: readonly string[]): number => {
  let deleted = 0;
  for (const key of keys) {
    if (store.lists.delete(key)) deleted += 1;
    if (store.zsets.delete(key)) deleted += 1;
    touch(store, key);
  }
  return deleted;
};

type FakeMulti = {
  zrem(key: string, ...members: string[]): FakeMulti;
  lpush(key: string, ...values: string[]): FakeMulti;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
};

const zrangeOf = (store: FakeStore, key: string, minRaw: unknown, maxRaw: unknown, extra: readonly (string | number)[]): string[] => {
  const min = minRaw === "-inf" ? Number.NEGATIVE_INFINITY : Number(minRaw);
  const max = maxRaw === "+inf" || maxRaw === "inf" ? Number.POSITIVE_INFINITY : Number(maxRaw);
  let offset = 0;
  let count = Number.POSITIVE_INFINITY;
  const limitAt = extra.findIndex((arg) => String(arg).toUpperCase() === "LIMIT");
  if (limitAt >= 0) {
    offset = Number(extra[limitAt + 1]);
    count = Number(extra[limitAt + 2]);
  }
  const entries = [...(store.zsets.get(key) ?? new Map<string, number>()).entries()]
    .filter(([, score]) => score >= min && score <= max)
    .sort(([aMember, aScore], [bMember, bScore]) => aScore - bScore || (aMember < bMember ? -1 : aMember > bMember ? 1 : 0));
  return entries.map(([member]) => member).slice(offset, offset + count);
};

const createFakeClient = (store: FakeStore) => {
  let status = "wait";
  let watched: Map<string, number> = new Map();
  const listeners: Array<(error: unknown) => void> = [];

  const brpop = (key: string, timeoutSec: number): Promise<[string, string] | null> => {
    store.commands.push("brpop");
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: [string, string] | null): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        store.waiters.delete(attempt);
        resolve(value);
      };
      const attempt = (): void => {
        const list = store.lists.get(key);
        if (list === undefined || list.length === 0) return;
        const value = list.pop();
        if (list.length === 0) store.lists.delete(key);
        if (value !== undefined) {
          bump(store, key);
          finish([key, value]);
        }
      };
      attempt();
      if (settled) return;
      store.waiters.add(attempt);
      if (timeoutSec > 0) timer = setTimeout(() => finish(null), timeoutSec * 1000);
    });
  };

  const client = {
    get status(): string { return status; },
    on(event: string, handler: (error: unknown) => void) {
      if (event === "error") listeners.push(handler);
      return client;
    },
    get errorListeners(): readonly ((error: unknown) => void)[] { return listeners; },
    async connect(): Promise<void> { status = "ready"; },
    disconnect(): void { status = "end"; },
    async quit(): Promise<"OK"> { status = "end"; return "OK"; },
    async brpop(key: string, timeoutSec: number): Promise<[string, string] | null> { return brpop(key, timeoutSec); },
    async lpush(key: string, ...values: string[]): Promise<number> {
      store.commands.push("lpush");
      return applyLpush(store, key, values);
    },
    async rpush(key: string, ...values: string[]): Promise<number> {
      store.commands.push("rpush");
      return applyRpush(store, key, values);
    },
    async zadd(key: string, score: number, member: string): Promise<number> {
      store.commands.push("zadd");
      return applyZadd(store, key, score, member);
    },
    async zrangebyscore(key: string, min: unknown, max: unknown, ...extra: Array<string | number>): Promise<string[]> {
      store.commands.push("zrangebyscore");
      store.onZrangebyscore?.(key);
      return zrangeOf(store, key, min, max, extra);
    },
    async zrem(key: string, ...members: string[]): Promise<number> {
      store.commands.push("zrem");
      return applyZrem(store, key, members);
    },
    async del(...keys: string[]): Promise<number> {
      store.commands.push("del");
      return applyDel(store, keys);
    },
    async watch(...keys: string[]): Promise<"OK"> {
      store.commands.push("watch");
      watched = new Map(keys.map((key) => [key, store.versions.get(key) ?? 0]));
      return "OK";
    },
    async unwatch(): Promise<"OK"> {
      store.commands.push("unwatch");
      watched.clear();
      return "OK";
    },
    multi(): FakeMulti {
      store.commands.push("multi");
      const queued: Array<() => unknown> = [];
      const tx: FakeMulti = {
        zrem(key, ...members) {
          store.commands.push("zrem");
          queued.push(() => applyZrem(store, key, members));
          return tx;
        },
        lpush(key, ...values) {
          store.commands.push("lpush");
          queued.push(() => applyLpush(store, key, values));
          return tx;
        },
        async exec() {
          store.commands.push("exec");
          const snapshot = watched;
          watched = new Map();
          for (const [key, version] of snapshot) {
            if ((store.versions.get(key) ?? 0) !== version) return null;
          }
          return queued.map((command) => [null, command()] as [Error | null, unknown]);
        },
      };
      return tx;
    },
  };
  return client;
};

// ── Harness ───────────────────────────────────────────────────────────────────

interface Harness {
  readonly store: FakeStore;
  readonly backend: QueueBackend;
  readonly dialledUrls: string[];
  readonly clients: ReturnType<typeof createFakeClient>[];
  readonly clock: { now: number };
  close(): Promise<void>;
}

const createHarness = async (): Promise<Harness> => {
  const store = createStore();
  const dialledUrls: string[] = [];
  const clients: ReturnType<typeof createFakeClient>[] = [];
  const clock = { now: 1_000 };
  const timing: Partial<WakeupTiming> = {
    pollSec: 0.02,
    promoteEveryMs: 5,
    backoffMs: () => 5,
    errorPauseMs: 2,
    now: () => clock.now,
  };
  const backend = await createRedisWakeupBackend({
    redisUrl: "redis://user:pass@redis.example:6379/3",
    aclCredential: { username: "fugue-tenant-acme", password: "minted-password" },
    tenant: TENANT,
    logger: silentLogger,
    timing,
    createClient: (redisUrl) => {
      dialledUrls.push(redisUrl);
      const client = createFakeClient(store);
      clients.push(client);
      return client as unknown as IoRedis;
    },
  });
  return { store, backend, dialledUrls, clients, clock, close: () => backend.close() };
};

const trigger = (runId: string): { readonly state: string; readonly context: { readonly tenant: TenantId } } => ({
  state: runId,
  context: { tenant: TENANT },
});

const closeQuietly = async (harness: Harness, ...handles: Array<Pick<QueueHandle<unknown, unknown>, "close"> | WorkerHandle>): Promise<void> => {
  await Promise.allSettled(handles.map((handle) => handle.close()));
  await harness.close().catch(() => {});
};

// ── Envelope (pure) ───────────────────────────────────────────────────────────

describe("wakeup envelope (pure)", () => {
  const envelopeArb = fc.record({
    jobId: fc.string({ minLength: 1 }),
    data: fc.record({
      state: fc.string({ minLength: 1 }),
      context: fc.record({ tenant: fc.string({ minLength: 1 }) }),
    }),
    attempt: fc.integer({ min: 1, max: 50 }),
    maxAttempts: fc.integer({ min: 1, max: 50 }),
  }).map((raw) => ({ ...raw, maxAttempts: Math.max(raw.maxAttempts, raw.attempt) }) satisfies WakeupEnvelope);

  it("PROPERTY roundtrip: parse(encode(x)) = x, and the same wakeup is one attempt later", async () => {
    await fc.assert(fc.property(envelopeArb, (envelope) => {
      const parsed = parseWakeupEnvelope(encodeWakeupEnvelope(envelope));
      expect(parsed).toEqual(ok(envelope));
      expect(nextAttemptOf(envelope)).toEqual({ ...envelope, attempt: envelope.attempt + 1 });
    }));
  });

  it("refuses a malformed stored wakeup without echoing its data", () => {
    expect(parseWakeupEnvelope("not json")).toEqual({ ok: false, error: "a stored wakeup is not JSON" });
    expect(parseWakeupEnvelope(JSON.stringify({ jobId: "r1", data: { state: 1, context: null }, attempt: 2, maxAttempts: 1 })))
      .toEqual({ ok: false, error: "a stored wakeup is malformed: attempt exceeds maxAttempts" });
    const extra = parseWakeupEnvelope(JSON.stringify({ jobId: "r1", data: { state: "r1", context: { tenant: "acme" } }, attempt: 1, maxAttempts: 1, secret: "hidden" }));
    expect(extra.ok).toBe(false);
    if (!extra.ok) {
      expect(extra.error).toStartWith("a stored wakeup is malformed:");
      expect(extra.error).not.toContain("hidden");
    }
  });

  it("keys are under the tenant's own keyspace", () => {
    expect(KEYS).toEqual({
      ready: "fugue:acme:hitl:wakeup:fugue-acme-hitl-runs:ready",
      delayed: "fugue:acme:hitl:wakeup:fugue-acme-hitl-runs:delayed",
    });
  });

  it("retry backoff doubles from half a second and is capped at fifteen", () => {
    expect(retryBackoffMs(1)).toBe(500);
    expect(retryBackoffMs(2)).toBe(1_000);
    expect(retryBackoffMs(3)).toBe(2_000);
    expect(retryBackoffMs(20)).toBe(15_000);
    expect(retryBackoffMs(100)).toBe(15_000);
  });
});

// ── Queue + worker over the fake driver ──────────────────────────────────────

describe("tenant wakeup queue", () => {
  it("enqueues under the tenant's keyspace, wakes one worker, and keeps no writable job state", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<string, { tenant: TenantId }>(QUEUE);
    const seen: Array<JobLike<string, unknown, { tenant: TenantId }>> = [];
    const worker = h.backend.createWorker<string, { tenant: TenantId }>(QUEUE, async (job) => {
      seen.push(job);
    }, { concurrency: 1 });
    try {
      await queue.enqueue("run-1", trigger("run-1") as never);
      await waitFor(() => seen.length === 1);
      const job = seen[0]!;
      expect(job.data).toEqual({ state: "run-1", context: { tenant: TENANT }, transitions: GENESIS_TRANSITIONS });
      await expect(job.updateData({} as never)).rejects.toThrow("keeps no checkpoint");
      await expect(job.updateProgress(50)).rejects.toThrow("keeps no progress");
      await expect(job.appendEvent({} as never)).rejects.toThrow("keeps no event log");
      expect(h.store.lists.has(KEYS.ready)).toBe(false);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("uses the worker's ACL credential bound over REDIS_URL for every connection", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
    const worker = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async () => {});
    try {
      expect(h.dialledUrls.length).toBeGreaterThanOrEqual(2);
      for (const url of h.dialledUrls) {
        expect(url).toBe("redis://fugue-tenant-acme:minted-password@redis.example:6379/3");
      }
      // No Lua, no scripting, no INFO: only the commands the tenant ACL allows.
      await queue.enqueue("run-1", trigger("run-1") as never);
      await sleep(20);
      expect(new Set(h.store.commands).size).toBeGreaterThan(0);
      for (const command of h.store.commands) expect(ALLOWED_COMMANDS.has(command)).toBe(true);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("delays a wakeup until its time, then promotes it to the ready list", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
    const seen: string[] = [];
    const worker = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async (job) => {
      seen.push(String(job.data.state));
    });
    try {
      await queue.enqueue("run-delayed", trigger("run-delayed") as never, { delayMs: 50 });
      await sleep(20);
      expect(seen).toEqual([]);
      expect(h.store.lists.has(KEYS.ready)).toBe(false);
      expect(h.store.zsets.get(KEYS.delayed)?.size).toBe(1);
      h.clock.now += 50;
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual(["run-delayed"]);
      expect(h.store.zsets.has(KEYS.delayed)).toBe(false);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("re-promotes when a concurrent delayed write aborts the promotion transaction", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
    const seen: string[] = [];
    const worker = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async (job) => {
      seen.push(String(job.data.state));
    });
    let injected = false;
    h.store.onZrangebyscore = (key) => {
      if (injected || key !== KEYS.delayed) return;
      injected = true;
      // A concurrent producer adds another due wakeup after WATCH: EXEC must abort.
      applyZadd(h.store, key, h.clock.now - 1, encodeWakeupEnvelope({ jobId: "concurrent", data: { state: "concurrent", context: { tenant: TENANT } }, attempt: 1, maxAttempts: 1 }));
    };
    try {
      await queue.enqueue("run-1", trigger("run-1") as never, { delayMs: 1 });
      h.clock.now += 10;
      await waitFor(() => seen.length === 2);
      expect(seen.sort()).toEqual(["concurrent", "run-1"]);
      expect(h.store.zsets.has(KEYS.delayed)).toBe(false);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("retries a failed wakeup with the backoff, then exhausts the attempt budget", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE, { defaultAttempts: 2 });
    const failed: Array<{ id: string; attempts: number; max: number }> = [];
    const exhausted: Array<{ id: string; attempts: number }> = [];
    const errors: Error[] = [];
    let calls = 0;
    let shouldFail = true;
    const worker = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async () => {
      calls += 1;
      if (shouldFail) throw new Error("slice failed");
    });
    worker.onFailed((id, _error, attempts, max) => { failed.push({ id, attempts, max }); });
    worker.onExhausted((id, _error, attempts) => { exhausted.push({ id, attempts }); });
    worker.onError((error) => { errors.push(error); });
    try {
      await queue.enqueue("run-fail", trigger("run-fail") as never);
      await waitFor(() => failed.length === 1);
      expect(calls).toBe(1);
      expect(failed).toEqual([{ id: "run-fail", attempts: 1, max: 2 }]);
      // The retry sits in the delayed set until its backoff elapses.
      expect(h.store.zsets.get(KEYS.delayed)?.size).toBe(1);
      h.clock.now += 5;
      await waitFor(() => exhausted.length === 1);
      expect(calls).toBe(2);
      expect(exhausted).toEqual([{ id: "run-fail", attempts: 2 }]);

      // A subsequent success is processed too, and the exhausted wakeup is not retried again.
      shouldFail = false;
      await queue.enqueue("run-ok", trigger("run-ok") as never);
      await waitFor(() => calls === 3);
      await sleep(20);
      expect(calls).toBe(3);
      expect(failed).toHaveLength(1);
      expect(exhausted).toHaveLength(1);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("reports a failed onFailed handler through onError and still calls the others", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE, { defaultAttempts: 2 });
    const errors: Error[] = [];
    let secondFailedHandlerCalled = false;
    let handled = false;
    const worker = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async () => {
      throw new Error("slice failed");
    });
    worker.onFailed(() => { if (!handled) { handled = true; throw new Error("handler failed"); } });
    worker.onFailed(() => { secondFailedHandlerCalled = true; });
    worker.onError((error) => { errors.push(error); });
    try {
      await queue.enqueue("run-1", trigger("run-1") as never);
      await waitFor(() => secondFailedHandlerCalled);
      expect(errors.map((e) => e.message)).toEqual(["handler failed"]);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("drops a malformed stored wakeup and reports it, then keeps consuming", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
    const errors: Error[] = [];
    const seen: string[] = [];
    const worker = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async (job) => {
      seen.push(String(job.data.state));
    });
    worker.onError((error) => { errors.push(error); });
    try {
      applyLpush(h.store, KEYS.ready, ["not-json"]);
      applyLpush(h.store, KEYS.ready, [JSON.stringify({ jobId: "x", data: { state: "r", context: {} }, attempt: 3, maxAttempts: 2 })]);
      await queue.enqueue("run-ok", trigger("run-ok") as never);
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual(["run-ok"]);
      expect(errors.map((e) => e.message)).toEqual([
        "dropped a wakeup: a stored wakeup is not JSON",
        "dropped a wakeup: a stored wakeup is malformed: attempt exceeds maxAttempts",
      ]);
    } finally {
      await closeQuietly(h, worker, queue);
    }
  });

  it("refuses options the trigger queue does not honour", async () => {
    const h = await createHarness();
    try {
      expect(() => h.backend.createQueue(QUEUE, { defaultAttempts: 0 })).toThrow("defaultAttempts");
      const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
      await expect(queue.enqueue("run-1", trigger("run-1") as never, { jobId: "dedup" })).rejects.toThrow("no job-id deduplication");
      await expect(queue.enqueue("run-1", trigger("run-1") as never, { priority: 1 })).rejects.toThrow("no priorities");
      await expect(queue.enqueue("run-1", trigger("run-1") as never, { attempts: 0 })).rejects.toThrow("attempts must be a finite integer >= 1");
      expect(() => h.backend.createWorker(QUEUE, async () => {}, { concurrency: 0 })).toThrow("concurrency");
    } finally {
      await h.close().catch(() => {});
    }
  });

  it("drain deletes ready and delayed wakeups", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
    try {
      await queue.enqueue("run-ready", trigger("run-ready") as never);
      await queue.enqueue("run-delayed", trigger("run-delayed") as never, { delayMs: 50 });
      expect(h.store.lists.has(KEYS.ready)).toBe(true);
      expect(h.store.zsets.has(KEYS.delayed)).toBe(true);
      await queue.drain();
      expect(h.store.lists.has(KEYS.ready)).toBe(false);
      expect(h.store.zsets.has(KEYS.delayed)).toBe(false);
    } finally {
      await closeQuietly(h, queue);
    }
  });

  it("closes a worker and backend idempotently, and a new worker can take the wakeups left behind", async () => {
    const h = await createHarness();
    const queue = h.backend.createQueue<{ runId: string }, { tenant: TenantId }>(QUEUE);
    const seen: string[] = [];
    const first = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async (job) => {
      seen.push(String(job.data.state));
    });
    await first.close();
    await first.close();
    await queue.enqueue("run-1", trigger("run-1") as never);
    const second = h.backend.createWorker<{ runId: string }, { tenant: TenantId }>(QUEUE, async (job) => {
      seen.push(String(job.data.state));
    });
    try {
      await waitFor(() => seen.length === 1);
      expect(seen).toEqual(["run-1"]);
    } finally {
      await closeQuietly(h, second, queue);
    }
    await h.close();
    await h.close();
  });
});
