/**
 * RunStore cancellation (#237): both stores withdraw a non-terminal run once,
 * leave the active index, answer a terminal run without rewriting it, and fence
 * a worker's late status write. The Redis store's compared-and-written metadata
 * also loses a write that raced the cancellation, leaving `cancelled` intact.
 */

import { describe, expect, it } from "bun:test";
import { err, nonEmptyString, ok } from "@fuguejs/framework";
import type { DagId, NodeId, Result, RunId } from "@fuguejs/framework";
import type { HitlRedisPort } from "../../../ports.js";
import { createInMemoryHitlRedis } from "./fixtures/in-memory-hitl-redis.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore, createRedisRunStore } from "../run-store.js";
import { createRunLeaseAuthority } from "../../ports.js";
import { markTeam } from "../../../domain/auth.js";
import { tenantId } from "../../../domain/tenant.js";
import { unbrokeredAccessOf } from "../../../domain/run-access.js";
import { epochMsOf } from "../../../domain/duration.js";
import { approvalRecordOf } from "../../decision.js";
import { parseActedBy, tryRunTimestampMs } from "../../types.js";
import type { ApprovalRecord, QueuedRunRecord, RunTimestampMs } from "../../types.js";

const unwrap = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(`expected Ok, got ${JSON.stringify(result.error)}`);
  return result.value;
};

const TENANT = unwrap(tenantId("tenant-a"));

const timestamp = (value: number): RunTimestampMs => unwrap(tryRunTimestampMs(value));

const UNBROKERED = { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) } as const;

const record = (runId = "run-1"): QueuedRunRecord => ({
  runId: runId as RunId,
  dagId: "dag-1" as DagId,
  ownerTeam: markTeam("sales"),
  input: {},
  authority: UNBROKERED,
  status: { kind: "queued" },
  checkpoint: '{"state":{"kind":"pending"}}',
  createdAtMs: timestamp(100),
  updatedAtMs: timestamp(100),
});

type StoreKind = "InMemoryRunStore" | "RedisRunStore";
type OpenStore = {
  readonly store: ReturnType<typeof createInMemoryRunStore> | ReturnType<typeof createRedisRunStore>;
  readonly now: { current: number };
  readonly leaseOf: (runId: RunId) => Promise<ReturnType<ReturnType<typeof createRunLeaseAuthority>["issuer"]["issue"]>>;
};

const acquireRedisLease = async (
  redis: HitlRedisPort,
  authority: ReturnType<typeof createRunLeaseAuthority>,
  runId: RunId,
  ownerToken = "worker-1",
) => {
  const lock = `fugue:${TENANT}:hitl:lock:${runId}`;
  const acquired = await redis.setNx(lock, ownerToken, { expiresInSec: 60 });
  if (!acquired.ok || !acquired.value) throw new Error(`failed to acquire test lease for ${runId}`);
  return authority.issuer.issue(runId, ownerToken, new AbortController().signal, new AbortController().signal);
};

const openStore = async (kind: StoreKind): Promise<OpenStore> => {
  const now = { current: 100 };
  if (kind === "InMemoryRunStore") {
    const leases = createInMemoryRunLeaseAuthority();
    const store = createInMemoryRunStore(leases, () => now.current);
    return { store, now, leaseOf: async (runId) => leases.acquire(runId, "worker-1") };
  }
  const { redis } = createInMemoryHitlRedis();
  const authority = createRunLeaseAuthority();
  const store = createRedisRunStore(redis, TENANT, { ttlSec: 3_600, now: () => now.current }, authority.verifier);
  return { store, now, leaseOf: (runId) => acquireRedisLease(redis, authority, runId) };
};

describe.each<StoreKind>(["InMemoryRunStore", "RedisRunStore"])("%s cancel (#237)", (kind) => {
  const runId = "run-1" as RunId;

  it("withdraws a run from every non-terminal state, stamps updatedAtMs and leaves the active index", async () => {
    const nonTerminal: readonly (
      | { readonly kind: "queued" }
      | { readonly kind: "running" }
      | { readonly kind: "suspended" }
      | { readonly kind: "awaiting-reauthorization" }
    )[] = [
      { kind: "queued" },
      { kind: "running" },
      { kind: "suspended" },
      { kind: "awaiting-reauthorization" },
    ];

    for (const [index, state] of nonTerminal.entries()) {
      const opened = await openStore(kind);
      const id = `run-${index}` as RunId;
      expect(await opened.store.create(record(id))).toEqual(ok({ kind: "created" }));
      if (state.kind !== "queued") {
        const lease = await opened.leaseOf(id);
        expect(await opened.store.setStatus(lease, { kind: "running" })).toEqual(ok(undefined));
        if (state.kind === "suspended") {
          expect(await opened.store.setStatus(lease, {
            kind: "suspended",
            nodeId: "review" as NodeId,
            prompt: nonEmptyString("ok?"),
          })).toEqual(ok(undefined));
        }
        if (state.kind === "awaiting-reauthorization") {
          expect(await opened.store.setStatus(lease, {
            kind: "awaiting-reauthorization",
            nodeId: "read" as NodeId,
            capability: "msgraph:sites.read",
            reason: "custody-expired",
          })).toEqual(ok(undefined));
        }
      }

      opened.now.current = 200;
      const cancelled = await opened.store.cancel(id);
      expect(cancelled.ok).toBe(true);
      if (!cancelled.ok) continue;
      expect(cancelled.value.kind).toBe("cancelled");
      expect(cancelled.value.record.status).toEqual({ kind: "cancelled" });
      expect(cancelled.value.record.updatedAtMs).toBe(timestamp(200));
      expect(await opened.store.countActiveRuns()).toEqual(ok(0));
      expect(await opened.store.listActiveRunIds()).toEqual(ok([]));
      const metadata = await opened.store.getMetadata(id);
      expect(metadata.ok && metadata.value?.status).toEqual({ kind: "cancelled" });
      expect(metadata.ok && metadata.value?.updatedAtMs).toBe(timestamp(200));
    }
  });

  it("is idempotent: a second cancel answers already-cancelled with the first timestamp", async () => {
    const opened = await openStore(kind);
    await opened.store.create(record());
    const first = await opened.store.cancel(runId);
    opened.now.current = 200;
    const second = await opened.store.cancel(runId);

    expect(first.ok && first.value.kind).toBe("cancelled");
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual({ kind: "already-cancelled", record: first.value.record });
    }
    expect(await opened.store.countActiveRuns()).toEqual(ok(0));
  });

  it("answers an already completed or failed run already-ended and rewrites nothing", async () => {
    for (const status of [
      { kind: "completed", output: 1 } as const,
      { kind: "failed", error: { kind: "aborted", reason: "no" } } as const,
    ]) {
      const opened = await openStore(kind);
      await opened.store.create(record());
      const lease = await opened.leaseOf(runId);
      await opened.store.setStatus(lease, { kind: "running" });
      await opened.store.setStatus(lease, status);
      opened.now.current = 200;

      const cancelled = await opened.store.cancel(runId);
      expect(cancelled.ok).toBe(true);
      if (!cancelled.ok) continue;
      expect(cancelled.value.kind).toBe("already-ended");
      expect(cancelled.value.record.status).toEqual(status);
      expect(cancelled.value.record.updatedAtMs).toBe(timestamp(100));
      const metadata = await opened.store.getMetadata(runId);
      expect(metadata.ok && metadata.value?.status).toEqual(status);
    }
  });

  it("answers an unknown run run-not-found", async () => {
    const opened = await openStore(kind);
    expect(await opened.store.cancel("ghost" as RunId)).toEqual(err({ kind: "run-not-found", runId: "ghost" as RunId }));
  });

  it("a worker's late status write is refused and never overwrites cancelled", async () => {
    const opened = await openStore(kind);
    await opened.store.create(record());
    const lease = await opened.leaseOf(runId);
    await opened.store.setStatus(lease, { kind: "running" });
    opened.now.current = 200;
    expect(await opened.store.cancel(runId)).toMatchObject(ok({ kind: "cancelled" }));
    opened.now.current = 300;

    const late = await opened.store.setStatus(lease, { kind: "failed", error: { kind: "aborted", reason: "late" } });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.kind).toBe("internal-invariant-violated");
    const metadata = await opened.store.getMetadata(runId);
    expect(metadata.ok && metadata.value?.status).toEqual({ kind: "cancelled" });
    expect(metadata.ok && metadata.value?.updatedAtMs).toBe(timestamp(200));
    expect(await opened.store.countActiveRuns()).toEqual(ok(0));
  });
});

describe("RedisRunStore metadata CAS vs cancellation (#237)", () => {
  it("a worker write comparing against pre-cancel bytes loses the race and leaves cancelled winning", async () => {
    const { redis: inner } = createInMemoryHitlRedis();
    const authority = createRunLeaseAuthority();
    let now = 100;
    let armed = false;
    let cancelledInside = false;
    let store!: ReturnType<typeof createRedisRunStore>;
    const runKey = `fugue:${TENANT}:hitl:run:run-1`;
    const redis: HitlRedisPort = {
      ...inner,
      async setAllIfValues(guards, writes) {
        if (armed && !cancelledInside && writes.some((write) => write.key === runKey)) {
          cancelledInside = true;
          const winner = await store.cancel("run-1" as RunId);
          if (!winner.ok || winner.value.kind !== "cancelled") {
            throw new Error("expected cancellation to win before the stale worker write");
          }
        }
        return inner.setAllIfValues(guards, writes);
      },
    };
    store = createRedisRunStore(redis, TENANT, { ttlSec: 3_600, now: () => now }, authority.verifier);
    await store.create(record());
    const lease = await acquireRedisLease(inner, authority, "run-1" as RunId);
    expect(await store.setStatus(lease, { kind: "running" })).toEqual(ok(undefined));

    now = 200;
    armed = true;
    const late = await store.setStatus(lease, { kind: "failed", error: { kind: "aborted", reason: "late" } });

    expect(cancelledInside).toBe(true);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.kind).toBe("internal-invariant-violated");
    const metadata = await store.getMetadata("run-1" as RunId);
    expect(metadata.ok && metadata.value?.status).toEqual({ kind: "cancelled" });
    expect(metadata.ok && metadata.value?.updatedAtMs).toBe(timestamp(200));
    expect(await store.countActiveRuns()).toEqual(ok(0));
  });
});

describe("RunStore checkpoint approvals with actedBy (#237)", () => {
  it("RedisRunStore round-trips an HTTP approval's actedBy beside its approver", async () => {
    const { redis } = createInMemoryHitlRedis();
    const authority = createRunLeaseAuthority();
    const store = createRedisRunStore(redis, TENANT, { ttlSec: 3_600, now: () => 100 }, authority.verifier);
    await store.create(record());
    const lease = await acquireRedisLease(redis, authority, "run-1" as RunId);
    const fence = unwrap(await store.beginExecution(lease, 30_000));
    const actedBy = unwrap(parseActedBy("  Alice in the bridge  "));
    const approvals: readonly ApprovalRecord[] = [
      approvalRecordOf("review" as NodeId, {
        channel: "http",
        approver: { kind: "admin" },
        actedBy,
        action: { kind: "approve" },
        decidedAtMs: epochMsOf(1),
      }),
    ];

    expect(await store.saveCheckpoint(lease, fence, { checkpoint: '{"state":{"kind":"pending"}}', approvals })).toEqual(ok(undefined));
    const fetched = await store.get("run-1" as RunId);
    expect(fetched.ok && fetched.value?.approvals).toEqual(approvals);
  });
});
