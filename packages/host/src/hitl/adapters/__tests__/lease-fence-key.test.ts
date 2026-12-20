// lease-fence-key.test.ts — the queue's single-flight lock and the run store's
// lease fence are one Redis key (ADR-0060): a lease the queue worker holds is
// the lease the store fences its writes on.

import { describe, it, expect } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { DagId, JobLike, QueueBackend, RunId, WorkerHandle } from "@fuguejs/framework";
import { markTeam } from "../../../domain/auth.js";
import { tenantId } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import { unbrokeredAccessOf } from "../../../domain/run-authority.js";
import { createRunLeaseAuthority } from "../../ports.js";
import type { RunLease } from "../../ports.js";
import { tryRunTimestampMs } from "../../types.js";
import type { QueuedRunRecord } from "../../types.js";
import { createRunQueue } from "../run-queue.js";
import { createRedisRunStore } from "../run-store.js";
import { runLeaseKey } from "../run-lease-key.js";
import { createInMemoryHitlRedis } from "./fixtures/in-memory-hitl-redis.js";

const TENANT = ((): TenantId => {
  const parsed = tenantId("tenant-a");
  if (!parsed.ok) throw new Error("test tenant id");
  return parsed.value;
})();
const RUN = "run-1" as RunId;

const createdAt = (() => {
  const parsed = tryRunTimestampMs(100);
  if (!parsed.ok) throw new Error("test timestamp");
  return parsed.value;
})();

const RECORD: QueuedRunRecord = {
  runId: RUN,
  dagId: "dag-1" as DagId,
  ownerTeam: markTeam("sales"),
  input: {},
  authority: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) },
  status: { kind: "queued" },
  checkpoint: '{"state":{"kind":"pending"}}',
  createdAtMs: createdAt,
  updatedAtMs: createdAt,
};

type Wakeup = (job: JobLike<RunId, unknown, { readonly tenant: TenantId }>) => Promise<void>;

/** A backend whose only job is to hand back the worker function the queue registers. */
const capturingBackend = (): { backend: QueueBackend; wakeup: () => Wakeup } => {
  let worker: Wakeup | undefined;
  const backend: QueueBackend = {
    createQueue: () => ({ async enqueue() {}, async drain() {}, async close() {} }) as never,
    createWorker: (_name, process) => {
      worker = process as never;
      return { onFailed() {}, onExhausted() {}, onError() {}, async close() {} } as WorkerHandle;
    },
    async close() {},
  };
  return {
    backend,
    wakeup: () => {
      if (worker === undefined) throw new Error("worker not started");
      return worker;
    },
  };
};

describe("HITL lease-fence key", () => {
  it("is tenant-prefixed under the hitl:lock namespace the per-tenant ACL grants", () => {
    expect(runLeaseKey(TENANT, RUN)).toBe("fugue:tenant-a:hitl:lock:run-1");
  });

  it("a lease the queue worker acquired fences the run store's writes, and holds the queue's lock token", async () => {
    const { redis, kv } = createInMemoryHitlRedis();
    const leases = createRunLeaseAuthority();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 3600, now: () => 200 }, leases.verifier);
    expect((await store.create(RECORD)).ok).toBe(true);
    const { backend, wakeup } = capturingBackend();
    const queue = createRunQueue({
      backend,
      redis,
      tenant: TENANT,
      leaseIssuer: leases.issuer,
      lockTtlSec: 60,
      newLockToken: () => "queue-owner",
    });

    const observed: { lockHolder?: string; statusWrite?: unknown } = {};
    queue.startWorker(async (lease: RunLease) => {
      observed.lockHolder = kv.get(runLeaseKey(TENANT, lease.runId));
      observed.statusWrite = await store.setStatus(lease, { kind: "running" });
      return ok(undefined);
    });
    await wakeup()({ data: { state: RUN, context: { tenant: TENANT } } } as never);

    expect(observed).toEqual({ lockHolder: "queue-owner", statusWrite: ok(undefined) });
  });
});
