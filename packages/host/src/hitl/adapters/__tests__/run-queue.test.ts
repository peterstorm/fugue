// run-queue.test.ts — single-flight lock + wakeup delivery (ADR-0060).
//
// Covers the three durability properties of the lock that the service-level
// fakes can't (they use a lock-free fake queue):
//   C2  the lock is acquired atomically WITH its TTL (SET NX EX), never a
//       setNx-then-set that can strand a run on a crash in the gap.
//   C1  a wakeup that LOSES the lock (another worker mid-slice) is RE-ENQUEUED
//       (deferred), never dropped — otherwise a decided run parks forever.
//   A1  a host-infra error from processRun is THROWN (so the queue retries),
//       not swallowed, and the lock is released first.

import { describe, it, expect } from "bun:test";
import { Queue } from "bullmq";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryBackend, ok, err } from "@fuguejs/framework";
import type { Result, RunId, QueueBackend, JobLike, WorkerHandle, EnqueueOpts, QueueOpts } from "@fuguejs/framework";
import type { HitlRedisPort, RedisPort } from "../../../ports.js";
import { requireHitlRedisPort } from "../../../adapters/redis-connectivity.js";
import type { HostError } from "../../../domain/host-error.js";
import { tenantId } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import { createRunLeaseAuthority } from "../../ports.js";
import type { RunLease } from "../../ports.js";
import { createRunQueue as createRunQueueAdapter, hitlQueueName, parseRunTrigger } from "../run-queue.js";
import { collectLogs } from "../../../adapters/__tests__/fixtures/log-capture.js";
import { createInMemoryHitlRedis } from "./fixtures/in-memory-hitl-redis.js";

/** Build a `TenantId` for a test from a known-good literal via the canonical constructor. */
const mkTenant = (s: string): TenantId => {
  const r = tenantId(s);
  if (!r.ok) throw new Error(`test tenant id "${s}" is invalid (kind: ${r.error.kind})`);
  return r.value;
};

const TENANT = mkTenant("tenant-a");
const OTHER_TENANT = mkTenant("tenant-b");

const RUN = "run-1" as RunId;
const leaseAuthority = createRunLeaseAuthority();
const createRunQueue = (
  deps: Omit<Parameters<typeof createRunQueueAdapter>[0], "leaseIssuer">,
): ReturnType<typeof createRunQueueAdapter> =>
  createRunQueueAdapter({ ...deps, leaseIssuer: leaseAuthority.issuer });
// The lock key is tenant-prefixed (AD-4 / FR-013 / SC-001) — assertions target
// the bound tenant's namespace.
const lockKey = (runId: string, tenant: TenantId = TENANT) => `fugue:${tenant}:hitl:lock:${runId}`;

// ── recording fake RedisPort ──────────────────────────────────────────────────
/** The shared in-memory Redis, recording every lock command the queue issues, landed or not. */
const fakeRedis = (preset: Record<string, string> = {}) => {
  const { redis: base, kv: m } = createInMemoryHitlRedis({ preset });
  const calls = {
    setNx: [] as { key: string; value: string; opts?: { expiresInSec?: number } | undefined }[],
    del: [] as string[],
    compareAndDelete: [] as { key: string; expected: string }[],
    compareAndExpire: [] as { key: string; expected: string; ttlSec: number }[],
  };
  const redis: HitlRedisPort = {
    ...base,
    del(k, ...additionalKeys) { calls.del.push(k, ...additionalKeys); return base.del(k, ...additionalKeys); },
    setNx(k, v, opts) { calls.setNx.push({ key: k, value: v, opts }); return base.setNx(k, v, opts); },
    compareAndDelete(k, expected) { calls.compareAndDelete.push({ key: k, expected }); return base.compareAndDelete(k, expected); },
    compareAndExpire(k, expected, ttlSec) { calls.compareAndExpire.push({ key: k, expected, ttlSec }); return base.compareAndExpire(k, expected, ttlSec); },
  };
  return { redis, calls, m };
};

// ── fake QueueBackend: captures the worker fn + records enqueues ───────────────
const fakeBackend = (enqueueFailure?: unknown) => {
  let workerFn: ((job: JobLike<RunId, unknown, { readonly tenant: TenantId }>) => Promise<void>) | undefined;
  const enqueued: { id: string; delayMs?: number | undefined }[] = [];
  let queueOpts: QueueOpts | undefined;
  const backend: QueueBackend = {
    createQueue(_name, opts) {
      queueOpts = opts;
      return {
        async enqueue(id: string, _data: { state: RunId; context: { readonly tenant: TenantId } }, eo?: EnqueueOpts) {
          if (enqueueFailure !== undefined) throw enqueueFailure;
          enqueued.push({ id, delayMs: eo?.delayMs });
        },
        async drain() {},
        async close() {},
      } as never;
    },
    createWorker(_name, process, _opts) {
      workerFn = process as never;
      return { onFailed() {}, onExhausted() {}, onError() {}, async close() {} } as WorkerHandle;
    },
    async close() {},
  };
  const job = (state: RunId, tenant: TenantId = TENANT): JobLike<RunId, unknown, { readonly tenant: TenantId }> => ({ data: { state, context: { tenant } } } as never);
  return { backend, enqueued, job, getWorker: () => workerFn!, getQueueOpts: () => queueOpts };
};

const okProcess = async (): Promise<Result<void, HostError>> => ok(undefined);

const expectActiveRenewalFailure = async (
  renew: HitlRedisPort["compareAndExpire"],
  loggedAs: string,
): Promise<void> => {
  const base = fakeRedis();
  const { logger, logs } = collectLogs();
  const redis: HitlRedisPort = { ...base.redis, compareAndExpire: renew };
  const fb = fakeBackend();
  const queue = createRunQueue({
    backend: fb.backend,
    redis,
    tenant: TENANT,
    lockTtlSec: 0.002,
    newLockToken: () => "owner-1",
    logger,
  });
  let aborted = false;
  queue.startWorker(async (lease) => {
    await new Promise<void>((resolve) => {
      if (lease.signal.aborted) {
        aborted = true;
        resolve();
        return;
      }
      lease.signal.addEventListener("abort", () => {
        aborted = true;
        resolve();
      }, { once: true });
    });
    return err({ kind: "run-lease-lost", runId: lease.runId });
  });

  await expect(fb.getWorker()(fb.job(RUN))).rejects.toThrow(`lock renewal failed for ${RUN}: ${loggedAs}`);
  expect(aborted).toBe(true);
  expect(logs[0]).toEqual({
    level: "error",
    msg: "hitl: lock renewal failed — aborting run slice for retry",
    data: { runId: RUN, error: loggedAs },
  });
  expect(base.calls.compareAndDelete).toEqual([{ key: lockKey(RUN), expected: "owner-1" }]);
};

describe("createRunQueue — BullMQ-compatible naming", () => {
  it("constructs a real BullMQ Queue with the tenant-qualified default", async () => {
    // Kept short: a unix socket path is capped at 104 bytes on macOS, and its
    // per-user tmpdir alone is ~50 (a full UUID name overflowed it).
    const socket = join(tmpdir(), `fugue-bq-${crypto.randomUUID().slice(0, 8)}.sock`);
    const redis = Bun.spawn([
      "redis-server",
      "--port", "0",
      "--unixsocket", socket,
      "--unixsocketperm", "700",
      "--save", "",
      "--appendonly", "no",
    ], { stdout: "ignore", stderr: "ignore" });
    for (let attempt = 0; attempt < 100 && !existsSync(socket); attempt++) {
      await Bun.sleep(5);
    }
    if (!existsSync(socket)) throw new Error("test Redis socket did not become ready");

    const name = hitlQueueName(TENANT);
    const queue = new Queue(name, { connection: { path: socket } });
    try {
      expect(queue.name).toBe("fugue-tenant-a-hitl-runs");
      await queue.waitUntilReady();
    } finally {
      await queue.close();
      redis.kill();
      await redis.exited;
      rmSync(socket, { force: true });
    }
  });

  it("rejects empty or colon-containing custom names before backend construction", () => {
    expect(() => hitlQueueName(TENANT, "")).toThrow("non-empty");
    expect(() => hitlQueueName(TENANT, "fugue:tenant-a:hitl:runs")).toThrow("must not contain ':'");
  });
});

describe("createRunQueue — enqueue boundary", () => {
  it("parses a durable trigger into branded ids only for the bound tenant", () => {
    expect(parseRunTrigger(
      { state: RUN, context: { tenant: TENANT } },
      TENANT,
    )).toEqual(ok({ state: RUN, context: { tenant: TENANT } }));

    for (const malformed of [
      null,
      {},
      { state: "bad run id", context: { tenant: TENANT } },
      { state: RUN, context: {} },
      { state: RUN, context: { tenant: "bad:tenant" } },
      { state: RUN, context: { tenant: OTHER_TENANT } },
    ]) {
      expect(parseRunTrigger(malformed, TENANT).ok).toBe(false);
    }
  });

  it("converts a backend enqueue throw into a typed Err", async () => {
    const { redis } = fakeRedis();
    const fb = fakeBackend(new Error("queue backend unavailable"));
    const queue = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });

    const result = await queue.queue.enqueue(RUN);

    expect(result).toEqual(err({
      kind: "redis-unavailable",
      operation: "HITL enqueue: queue backend unavailable",
    }));
  });

  it("rejects an empty lease owner token at the capability constructor", () => {
    expect(() => leaseAuthority.issuer.issue(RUN, "", new AbortController().signal, new AbortController().signal)).toThrow("non-empty");
  });

  it("keeps owner authority local and rejects copied or cross-authority leases", () => {
    const controller = new AbortController();
    const lease = leaseAuthority.issuer.issue(RUN, "owner-secret", controller.signal, new AbortController().signal);
    const unrelatedAuthority = createRunLeaseAuthority();
    expect("ownerToken" in lease).toBe(false);
    expect(leaseAuthority.verifier.ownerToken(lease)).toBe("owner-secret");

    const forged = { ...lease } as RunLease;
    expect(leaseAuthority.verifier.ownerToken(forged)).toBeNull();
    expect(unrelatedAuthority.verifier.ownerToken(lease)).toBeNull();

    controller.abort();
    expect(leaseAuthority.verifier.ownerToken(lease)).toBeNull();
    // @ts-expect-error — owner authority is not exposed on the capability.
    void lease.ownerToken;
  });
});

describe("createRunQueue — single-flight lock", () => {
  it("C2: acquires the lock atomically with its TTL (SET NX EX), not setNx-then-set", async () => {
    const { redis, calls } = fakeRedis();
    const fb = fakeBackend();
    const q = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 300,
      newLockToken: () => "owner-1",
    });
    q.startWorker(okProcess, { concurrency: 2 });

    await fb.getWorker()(fb.job(RUN));

    // The single setNx carries the TTL atomically. HitlRedisPort deliberately
    // exposes no separate `set`, making the old crash-prone two-call path
    // unrepresentable to this adapter.
    expect(calls.setNx).toEqual([{ key: lockKey(RUN), value: "owner-1", opts: { expiresInSec: 300 } }]);
    // Release uses the same owner token in the atomic comparator.
    expect(calls.compareAndDelete).toEqual([{ key: lockKey(RUN), expected: "owner-1" }]);
  });

  it("an expired holder cannot delete a successor worker's lock", async () => {
    const { redis, calls, m } = fakeRedis();
    const fb = fakeBackend();
    const q = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 1,
      newLockToken: () => "expired-owner",
    });
    q.startWorker(async () => {
      // Simulate this lease expiring and a successor acquiring before finally.
      m.set(lockKey(RUN), "successor-owner");
      return ok(undefined);
    });

    await fb.getWorker()(fb.job(RUN));

    expect(calls.compareAndDelete).toEqual([{ key: lockKey(RUN), expected: "expired-owner" }]);
    expect(m.get(lockKey(RUN))).toBe("successor-owner");
  });

  it("logs the typed Redis failure kind when ownership-checked release fails", async () => {
    const base = fakeRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async compareAndDelete() {
        return err({ kind: "redis-unavailable", operation: "WATCH/EXEC release" });
      },
    };
    const warnings: Array<Record<string, unknown>> = [];
    const fb = fakeBackend();
    const q = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 300,
      logger: { info() {}, error() {}, warn(_message, data) { warnings.push(data ?? {}); } },
    });
    q.startWorker(okProcess);

    await fb.getWorker()(fb.job(RUN));

    expect(warnings).toEqual([{ runId: RUN, error: "redis-unavailable" }]);
  });

  it("a throwing release logger cannot turn best-effort cleanup diagnostics into worker failure", async () => {
    const base = fakeRedis();
    const redis: HitlRedisPort = {
      ...base.redis,
      async compareAndDelete() {
        return err({ kind: "redis-unavailable", operation: "WATCH/EXEC release" });
      },
    };
    const fb = fakeBackend();
    const q = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 300,
      logger: { info() {}, error() {}, warn() { throw new Error("logger transport failed"); } },
    });
    q.startWorker(okProcess);

    await expect(fb.getWorker()(fb.job(RUN))).resolves.toBeUndefined();
  });

  it("C1: re-enqueues (deferred) a wakeup that loses the lock — never drops it", async () => {
    let processed = 0;
    // Lock already held by another worker.
    const { redis } = fakeRedis({ [lockKey(RUN)]: "1" });
    const fb = fakeBackend();
    const q = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300, lockContentionDelayMs: 1500 });
    q.startWorker(async () => { processed++; return ok(undefined); }, { concurrency: 2 });

    await fb.getWorker()(fb.job(RUN));

    expect(processed).toBe(0); // did NOT run the slice (lock held)…
    expect(fb.enqueued).toEqual([{ id: RUN, delayMs: 1500 }]); // …but preserved the wakeup
  });

  it("C1: a failed deferred re-enqueue throws so the queue retries the wakeup", async () => {
    const { redis } = fakeRedis({ [lockKey(RUN)]: "owner" });
    const fb = fakeBackend(new Error("deferred enqueue failed"));
    const queue = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });
    queue.startWorker(okProcess);

    await expect(fb.getWorker()(fb.job(RUN))).rejects.toThrow(/failed to defer wakeup/);
  });

  it("C1: a throwing contention logger cannot prevent deferred re-enqueue", async () => {
    const { redis } = fakeRedis({ [lockKey(RUN)]: "owner" });
    const fb = fakeBackend();
    const q = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 300,
      lockContentionDelayMs: 250,
      logger: {
        info() {},
        error() {},
        warn() { throw new Error("logger transport failed"); },
      },
    });
    q.startWorker(okProcess);

    await expect(fb.getWorker()(fb.job(RUN))).resolves.toBeUndefined();
    expect(fb.enqueued).toEqual([{ id: RUN, delayMs: 250 }]);
  });

  it("C1: the preserved wakeup is processed once the lock frees (decision not lost)", async () => {
    let processed = 0;
    const { redis, m } = fakeRedis({ [lockKey(RUN)]: "1" });
    const fb = fakeBackend();
    const q = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });
    q.startWorker(async () => { processed++; return ok(undefined); }, { concurrency: 2 });

    await fb.getWorker()(fb.job(RUN)); // contention → deferred
    expect(processed).toBe(0);
    expect(fb.enqueued).toHaveLength(1);

    m.delete(lockKey(RUN)); // the holding worker finishes (lock freed)
    await fb.getWorker()(fb.job(RUN)); // the deferred wakeup runs
    expect(processed).toBe(1);
  });

  it("A1: throws on a host-infra processRun error (so the queue retries) and releases the lock first", async () => {
    const { redis, calls } = fakeRedis();
    const fb = fakeBackend();
    const q = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });
    q.startWorker(async () => err({ kind: "redis-unavailable", operation: "run-store get" }), { concurrency: 2 });

    await expect(fb.getWorker()(fb.job(RUN))).rejects.toThrow(/processRun failed for run-1/);
    // The finally attempted an ownership-checked release even though the slice threw.
    expect(calls.compareAndDelete).toHaveLength(1);
  });

  it("A1: a throwing process-error logger cannot replace the retry-triggering worker failure", async () => {
    const { redis, calls } = fakeRedis();
    const fb = fakeBackend();
    const q = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 300,
      logger: { info() {}, warn() {}, error() { throw new Error("logger transport failed"); } },
    });
    q.startWorker(async () => err({ kind: "redis-unavailable", operation: "run-store get" }));

    await expect(fb.getWorker()(fb.job(RUN))).rejects.toThrow(/processRun failed for run-1/);
    expect(calls.compareAndDelete).toHaveLength(1);
  });

  it("A1: configures the queue with a retry budget (defaultAttempts > 1)", () => {
    const { redis } = fakeRedis();
    const fb = fakeBackend();
    createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300, maxAttempts: 7 });
    expect(fb.getQueueOpts()?.defaultAttempts).toBe(7);
  });

  it("logs once when a wakeup has used its last attempt, with the reason", async () => {
    const base = fakeRedis();
    let tries = 0;
    const redis: HitlRedisPort = {
      ...base.redis,
      async setNx() { tries += 1; return err({ kind: "redis-unavailable", operation: "lock" }); },
    };
    const backend = createInMemoryBackend();
    const { logger, logs } = collectLogs();
    const q = createRunQueue({ backend, redis, tenant: TENANT, lockTtlSec: 300, maxAttempts: 3, logger });
    q.startWorker(okProcess);

    expect((await q.queue.enqueue(RUN)).ok).toBe(true);
    // The in-memory queue runs its jobs on `drain`, which the run queue does not expose.
    await backend.createQueue(hitlQueueName(TENANT), { defaultAttempts: 3 }).drain();

    expect(tries).toBe(3);
    expect(logs).toEqual([{
      level: "error",
      msg: "hitl: wakeup gave up after its last attempt",
      data: { jobId: RUN, attempts: 3, error: `hitl: lock acquire failed for ${RUN}: redis-unavailable` },
    }]);
  });

  it("returns the worker, so a closed one takes no more wakeups", async () => {
    const { redis } = fakeRedis();
    const backend = createInMemoryBackend();
    const q = createRunQueue({ backend, redis, tenant: TENANT, lockTtlSec: 300 });
    let processed = 0;
    const worker = q.startWorker(async () => { processed += 1; return ok(undefined); });
    const drain = () => backend.createQueue(hitlQueueName(TENANT)).drain();

    await q.queue.enqueue(RUN);
    await drain();
    expect(processed).toBe(1);

    await worker.close(1_000);
    await q.queue.enqueue(RUN);
    await drain();
    expect(processed).toBe(1);
  });

  it("rejects missing HITL transaction capabilities and narrows admin commands at composition", () => {
    const base = fakeRedis();
    const complete: RedisPort = {
      ...base.redis,
      async set(key, value) { base.m.set(key, value); return ok("OK"); },
      async scan() { return ok({ cursor: "0", keys: [...base.m.keys()] }); },
    };
    const { compareAndExpire: _renewal, ...withoutRenewal } = complete;
    const { setAllIfValues: _commit, ...withoutCommit } = complete;

    expect(() => requireHitlRedisPort(withoutRenewal)).toThrow("compareAndExpire");
    // The re-authorization commit's all-or-nothing write is a HITL capability too.
    expect(() => requireHitlRedisPort(withoutCommit)).toThrow("setAllIfValues");
    const narrowed = requireHitlRedisPort(complete);
    // @ts-expect-error — tenant-scoped HITL code cannot enumerate Redis keys.
    void narrowed.scan;
    expect(base.calls.setNx).toHaveLength(0);
  });

  it("renews a long-running slice with the acquired owner token and configured TTL", async () => {
    const base = fakeRedis();
    let renewalObserved!: () => void;
    const renewed = new Promise<void>((resolve) => { renewalObserved = resolve; });
    const redis: HitlRedisPort = {
      ...base.redis,
      async compareAndExpire(key, expected, ttlSec) {
        const result = await base.redis.compareAndExpire(key, expected, ttlSec);
        renewalObserved();
        return result;
      },
    };
    const fb = fakeBackend();
    const queue = createRunQueue({
      backend: fb.backend,
      redis,
      tenant: TENANT,
      lockTtlSec: 0.01,
      newLockToken: () => "renewing-owner",
    });
    queue.startWorker(async () => {
      await renewed;
      return ok(undefined);
    });

    await fb.getWorker()(fb.job(RUN));

    expect(base.calls.compareAndExpire).toContainEqual({
      key: lockKey(RUN),
      expected: "renewing-owner",
      ttlSec: 0.01,
    });
  });

  it("aborts an active slice and retries when lease ownership is lost", async () => {
    await expectActiveRenewalFailure(async () => ok(false), "ownership-lost");
  });

  it("aborts an active slice and retries when lease renewal returns a typed error", async () => {
    await expectActiveRenewalFailure(async () => err({ kind: "redis-unavailable", operation: "renew" }), "redis-unavailable");
  });

  it("aborts an active slice and retries when lease renewal throws", async () => {
    await expectActiveRenewalFailure(async () => { throw new Error("renew threw"); }, "redis-unavailable");
  });

  it("throws when the lock STORE is unavailable (wakeup retried, not acked-and-dropped)", async () => {
    const base = fakeRedis();
    const redis: HitlRedisPort = { ...base.redis, async setNx() { return err({ kind: "redis-unavailable", operation: "SETNX" }); } };
    const fb = fakeBackend();
    const q = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });
    q.startWorker(okProcess, { concurrency: 2 });

    await expect(fb.getWorker()(fb.job(RUN))).rejects.toThrow(/lock acquire failed/);
  });
});

describe("createRunQueue — a worker that closes while a slice runs", () => {
  /** A queue on `fakeBackend` whose worker, like BullMQ's, closes only once its running wakeup has settled. */
  const closingWorker = (
    processRun: (lease: RunLease) => Promise<Result<void, HostError>>,
    opts: { readonly lockTtlSec?: number; readonly closeFails?: Error } = {},
  ) => {
    const base = fakeRedis();
    const fb = fakeBackend();
    let running: Promise<void> = Promise.resolve();
    const backend: QueueBackend = {
      ...fb.backend,
      createWorker: (name, process, workerOpts) => ({
        ...fb.backend.createWorker(name, process, workerOpts),
        close: async () => {
          if (opts.closeFails !== undefined) throw opts.closeFails;
          await running;
        },
      }),
    };
    const { logger, logs } = collectLogs();
    const worker = createRunQueue({ backend, redis: base.redis, tenant: TENANT, lockTtlSec: opts.lockTtlSec ?? 300, logger })
      .startWorker(processRun);
    const deliver = (): Promise<void> => {
      running = fb.getWorker()(fb.job(RUN));
      return running;
    };
    return { ...base, worker, deliver, logs };
  };

  it("asks for a handover when the drain time is up, and holds and renews the lease until the step returns", async () => {
    const stepReturns = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<RunLease>();
    // A step that ignores the stop: it is told, and goes on.
    const { worker, deliver, m, calls, logs } = closingWorker(async (lease) => {
      lease.handover.addEventListener("abort", () => asked.resolve(lease), { once: true });
      await stepReturns.promise;
      return ok(undefined);
    }, { lockTtlSec: 0.01 });
    const delivery = deliver();
    let closed = false;
    const closing = worker.close(5).then(() => { closed = true; });

    const lease = await asked.promise;
    const renewals = calls.compareAndExpire.length;
    await Bun.sleep(60);
    expect(calls.compareAndExpire.length).toBeGreaterThan(renewals);
    expect(lease.signal.aborted).toBe(false);
    expect(m.has(lockKey(RUN))).toBe(true);
    expect(closed).toBe(false);

    stepReturns.resolve();
    await Promise.all([delivery, closing]);
    expect(m.has(lockKey(RUN))).toBe(false);
    expect(logs).toEqual([]);
  });

  it("lets a slice that finishes in time finish", async () => {
    let asked: boolean | undefined;
    const { worker, deliver } = closingWorker(async (lease) => {
      await Bun.sleep(5);
      asked = lease.handover.aborted;
      return ok(undefined);
    });
    const delivery = deliver();

    await worker.close(5_000);

    await delivery;
    expect(asked).toBe(false);
  });

  it("asks at once for the run of a wakeup claimed after the drain time", async () => {
    const asked: boolean[] = [];
    const { worker, deliver } = closingWorker(async (lease) => { asked.push(lease.handover.aborted); return ok(undefined); });
    await worker.close(0);
    await deliver();
    expect(asked).toEqual([true]);
  });

  it("asks for a handover when the close gives up on running slices", async () => {
    const gaveUp = new Error("Redis is gone");
    let lease: RunLease | undefined;
    const stepReturns = Promise.withResolvers<void>();
    const { worker, deliver } = closingWorker(async (held) => {
      lease = held;
      await stepReturns.promise;
      return ok(undefined);
    }, { closeFails: gaveUp });
    const delivery = deliver();
    while (lease === undefined) await Bun.sleep(1);

    await expect(worker.close(60_000)).rejects.toBe(gaveUp);

    expect(lease.handover.aborted).toBe(true);
    stepReturns.resolve();
    await delivery;
  });
});

describe("createRunQueue — isHeld", () => {
  it("answers whether a worker of this tenant holds the run", async () => {
    const { redis, m } = fakeRedis({ [lockKey(RUN, OTHER_TENANT)]: "1" });
    const { queue } = createRunQueue({ backend: fakeBackend().backend, redis, tenant: TENANT, lockTtlSec: 300 });

    expect(await queue.isHeld(RUN)).toEqual(ok(false));
    m.set(lockKey(RUN), "owner");
    expect(await queue.isHeld(RUN)).toEqual(ok(true));
  });

  it("returns Redis's failure rather than guessing", async () => {
    const down: HostError = { kind: "redis-unavailable", operation: "GET" };
    const redis: HitlRedisPort = { ...fakeRedis().redis, async get() { return err(down); } };
    const { queue } = createRunQueue({ backend: fakeBackend().backend, redis, tenant: TENANT, lockTtlSec: 300 });

    expect(await queue.isHeld(RUN)).toEqual(err(down));
  });
});

describe("createRunQueue — cross-tenant wakeup isolation (SECURITY: AD-4 / FR-013 / SC-001)", () => {
  it("rejects a malformed durable run id before any lock-key construction", async () => {
    const { redis, calls } = fakeRedis();
    const fb = fakeBackend();
    const queue = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });
    queue.startWorker(okProcess);
    const malformedJob = {
      data: { state: "bad run id", context: { tenant: TENANT } },
    };

    await expect(fb.getWorker()(malformedJob as never)).rejects.toThrow("invalid HITL queue trigger run id");
    expect(calls.setNx).toHaveLength(0);
  });

  it("rejects a trigger carrying another tenant before it can acquire that tenant's lock", async () => {
    const { redis, calls } = fakeRedis();
    const fb = fakeBackend();
    const queue = createRunQueue({ backend: fb.backend, redis, tenant: TENANT, lockTtlSec: 300 });
    queue.startWorker(okProcess);

    await expect(fb.getWorker()(fb.job(RUN, OTHER_TENANT))).rejects.toThrow("cross-tenant wakeup");
    expect(calls.setNx).toHaveLength(0);
  });

  it("two queues bound to different tenants do NOT contend on the same runId's lock", async () => {
    // ONE shared Redis, two queues for different tenants. Tenant A holds its lock
    // for RUN; tenant B's worker must NOT see it as contended — its lock key lives
    // under a DIFFERENT tenant prefix, so it acquires and runs its own slice.
    const { redis, calls, m } = fakeRedis({ [lockKey(RUN, TENANT)]: "1" });
    const fb = fakeBackend();
    let bProcessed = 0;
    const qB = createRunQueue({ backend: fb.backend, redis, tenant: OTHER_TENANT, lockTtlSec: 300 });
    qB.startWorker(async () => { bProcessed++; return ok(undefined); }, { concurrency: 2 });

    await fb.getWorker()(fb.job(RUN, OTHER_TENANT));

    // Tenant B ran its slice (no false contention against tenant A's lock)…
    expect(bProcessed).toBe(1);
    // …acquiring and releasing ONLY its own tenant-prefixed lock key.
    expect(calls.setNx).toHaveLength(1);
    expect(calls.setNx[0]?.key).toBe(lockKey(RUN, OTHER_TENANT));
    expect(calls.compareAndDelete[0]?.key).toBe(lockKey(RUN, OTHER_TENANT));
    // Tenant A's lock key is untouched (B physically cannot name it).
    expect(m.get(lockKey(RUN, TENANT))).toBe("1");
    expect(calls.compareAndDelete.some((c) => c.key === lockKey(RUN, TENANT))).toBe(false);
  });
});
