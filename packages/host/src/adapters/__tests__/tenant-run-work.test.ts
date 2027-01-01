/** Which runs make a tenant need a worker (ADR-0135), over the real stores on an in-memory Redis. */

import { describe, expect, test } from "bun:test";
import { asReviewWindowMs, dagId, err, nodeId, nonEmptyString, ok, runId } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { UNBROKERED_AUTHORITY } from "../../domain/__tests__/fixtures/admitted-run.js";
import { epochMsOf } from "../../domain/duration.js";
import { createRedisDecisionStore } from "../../hitl/adapters/decision-store.js";
import { runLeaseKey } from "../../hitl/adapters/run-lease-key.js";
import { createRedisRunStore } from "../../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../../hitl/ports.js";
import type { SuspendedStatus, WorkerStatusUpdate } from "../../hitl/run-status.js";
import { tryRunTimestampMs } from "../../hitl/types.js";
import { tenantId } from "../../domain/tenant.js";
import type { RedisPort } from "../../ports.js";
import { unwrap } from "../../hitl/__tests__/fixtures/identity-generators.js";
import { createTenantRunWork } from "../tenant-run-work.js";
import { createMemoryRedis } from "./fixtures/memory-redis.js";

const TENANT = unwrap(tenantId("acme"));
const AT = unwrap(tryRunTimestampMs(1));
const GATE = nodeId("review");
const RUNNING: WorkerStatusUpdate = { kind: "running" };
const SUSPENDED: SuspendedStatus = { kind: "suspended", nodeId: GATE, prompt: nonEmptyString("ok?") };
const TTL = { ttlSec: 60 };

const world = (now = 1) => {
  const memory = createMemoryRedis();
  const leases = createRunLeaseAuthority();
  const store = createRedisRunStore(memory.port, TENANT, { ...TTL, now: () => 1 }, leases.verifier);
  const decisions = createRedisDecisionStore(memory.port, TENANT, TTL);
  const logged: { readonly msg: string; readonly data: Record<string, unknown> | undefined }[] = [];
  const log = (msg: string, data?: Record<string, unknown>): void => void logged.push({ msg, data });
  const logger = { info: log, warn: log, error: log };
  /** A run brought through `statuses` by a worker that still holds its lease. */
  const run = async (name: string, ...statuses: readonly WorkerStatusUpdate[]): Promise<RunId> => {
    const id = runId(name);
    unwrap(await store.create({
      runId: id, dagId: dagId("d"), ownerTeam: markTeam("t"), input: null, authority: UNBROKERED_AUTHORITY,
      status: { kind: "queued" }, checkpoint: "{}", createdAtMs: AT, updatedAtMs: AT,
    }));
    memory.seed(runLeaseKey(TENANT, id), "worker");
    const never = new AbortController().signal;
    for (const status of statuses) unwrap(await store.setStatus(leases.issuer.issue(id, "worker", never, never), status));
    return id;
  };
  const workOver = (redis: RedisPort) => createTenantRunWork(redis, { hostWindowSec: 60, clock: () => now, logger });
  return { memory, decisions, logged, run, workOver, hasWork: () => workOver(memory.port)(TENANT) };
};

describe("createTenantRunWork (ADR-0135)", () => {
  test("a tenant without runs has no work", async () => {
    expect(await world().hasWork()).toEqual(ok(false));
  });

  test.each<[string, readonly WorkerStatusUpdate[], boolean]>([
    ["queued", [], true],
    ["running, held by a worker", [RUNNING], true],
    ["waiting for a review", [RUNNING, SUSPENDED], false],
    ["completed", [RUNNING, { kind: "completed", output: 1 }], false],
    // It holds no delegation, so there is no window left to wait for: a worker has to fail it.
    ["waiting for a re-authorization that cannot come", [RUNNING, { kind: "awaiting-reauthorization", nodeId: GATE, capability: "c", reason: "refused" }], true],
  ])("a run that is %s", async (_name, statuses, expected) => {
    const { run, hasWork } = world();
    await run("r", ...statuses);
    expect(await hasWork()).toEqual(ok(expected));
  });

  test("a reviewed run has work once the decision is recorded", async () => {
    const { run, decisions, hasWork } = world();
    const id = await run("r", RUNNING, SUSPENDED);
    unwrap(await decisions.preparePending(id, GATE));
    expect(await hasWork()).toEqual(ok(false));
    unwrap(await decisions.resolvePending(id, GATE, {
      channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: epochMsOf(2),
    }));
    expect(await hasWork()).toEqual(ok(true));
  });

  test("a review nobody decided is work from the instant its window closes, so a tenant without a worker gets one to end it (ADR-0137)", async () => {
    // Parked at 1 ms, open for 60 s.
    for (const [now, expected] of [[60_000, false], [60_001, true]] as const) {
      const { run, decisions, hasWork } = world(now);
      unwrap(await decisions.preparePending(await run("r", RUNNING, SUSPENDED), GATE));
      expect(await hasWork()).toEqual(ok(expected));
    }
  });

  test("a review's own deadline is work from its instant on, though the supervisor has no DAG to read it from (ADR-0144)", async () => {
    for (const [now, expected] of [[5_000, false], [5_001, true]] as const) {
      const { run, decisions, hasWork } = world(now);
      unwrap(await decisions.preparePending(await run("r", RUNNING, { ...SUSPENDED, decideWithinMs: asReviewWindowMs(5_000)! }), GATE));
      expect(await hasWork()).toEqual(ok(expected));
    }
  });

  test("a review's stored window closes it at the tenant's deadline, not the supervisor's host window (ADR-0144, amended)", async () => {
    for (const [window, now, expected] of [
      [5_000, 5_000, false],
      [5_000, 5_001, true],
      [120_000, 60_001, false],
      [120_000, 120_001, true],
    ] as const) {
      const { run, hasWork } = world(now);
      await run("r", RUNNING, { ...SUSPENDED, reviewWindowMs: asReviewWindowMs(window)! });
      expect(await hasWork()).toEqual(ok(expected));
    }
  });

  test("one run with work is enough, whatever the others do; an unreadable record is none, and is reported", async () => {
    const { memory, run, hasWork, logged } = world();
    const corrupt = await run("a-corrupt");
    memory.seed(`fugue:${TENANT}:hitl:run:${corrupt}`, "{");
    await run("b-waiting", RUNNING, SUSPENDED);
    expect(await hasWork()).toEqual(ok(false));
    expect(logged).toContainEqual({
      msg: expect.stringContaining("corrupt run metadata"), data: expect.objectContaining({ tenant: TENANT, runId: corrupt }),
    });
    await run("c-queued");
    expect(await hasWork()).toEqual(ok(true));
  });

  test("another tenant's run is not this tenant's work", async () => {
    const { memory, run, workOver } = world();
    await run("r");
    expect(await workOver(memory.port)(unwrap(tenantId("globex")))).toEqual(ok(false));
  });

  test("a Redis that fails is an Err, for the list and for one record", async () => {
    const { memory, run, workOver } = world();
    await run("r");
    const down = err({ kind: "redis-unavailable", operation: "down" } as const);
    expect(await workOver({ ...memory.port, sMembers: async () => down })(TENANT)).toEqual(down);
    // The listing reads the record once, the check a second time.
    let reads = 0;
    expect(await workOver({ ...memory.port, get: async (key) => (++reads > 1 ? down : memory.port.get(key)) })(TENANT)).toEqual(down);
  });
});
