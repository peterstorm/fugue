/**
 * REAL-SERVER HITL wakeup under the tenant's Redis ACL user (ADR-0145, #229).
 *
 * A tenant worker with the per-tenant ACL credential must run its whole HITL
 * lifecycle — enqueue a wakeup, wake the slice that parks the run for review,
 * approve, wake the next slice and complete — without a single BullMQ key or
 * command Redis refuses. The HITL stores use the scoped connection; the wakeup
 * queue uses the same credential bound over the supervisor's `REDIS_URL`.
 *
 * The ACL user is provisioned through the production `apply`; the test then
 * proves the keys lived in the tenant's own keyspace, that no `bull:*` key was
 * written, and that deregistration purges both the tenant keyspace and the
 * legacy BullMQ queue.
 *
 * GATED: with no `REDIS_URL`, the suite is skipped.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import Redis from "ioredis";
import { z } from "zod";
import {
  DAG_INPUT,
  createFetchNode,
  defineDag,
  gitSha,
  noopTracer,
  ok,
  runId as makeRunId,
  withHumanReview,
} from "@fuguejs/framework";
import type { DagDef, NodeId, Result, RunId } from "@fuguejs/framework";
import { createRedisConnectivity } from "../../adapters/redis-connectivity.js";
import { composeRunAuthorityWiring } from "../../adapters/run-authority-wiring.js";
import { composeHitlRunService } from "../../adapters/run-composition.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { epochMsOf } from "../../domain/duration.js";
import { freeze } from "../../domain/registry.js";
import type { IdentityTransports } from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant.js";
import { createRedisWakeupBackend } from "../../hitl/adapters/redis-wakeup-queue.js";
import { hitlQueueName } from "../../hitl/adapters/run-queue.js";
import { purgeTenantKeyspace } from "../../supervisor/lifecycle/purge-keyspace.js";
import { aclUsername } from "../../supervisor/secrets/redis-acl.js";
import { apply } from "../../supervisor/secrets/redis-acl-provisioner.js";
import type { AppliedAclCredential, RedisAclAdminPort } from "../../supervisor/secrets/redis-acl-provisioner.js";
import { makeConfig, mkTenant } from "../fixtures/host-boot-fakes.js";
import { mappedHostInfra, registeredMapDag } from "../fixtures/mapped-host.js";
import { SILENT_LOGGER } from "../fixtures/run-authority-fakes.js";

const redisUrl = process.env.REDIS_URL;

const unwrap = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

const TENANT: TenantId = mkTenant(`wakeupacl${crypto.randomUUID().slice(0, 8)}`);

const realAclAdmin = (client: Redis): RedisAclAdminPort => ({
  setUser: async (username, rules) => {
    try {
      await client.call("ACL", "SETUSER", username, ...rules);
      return ok(undefined);
    } catch (error) {
      return { ok: false, error: { kind: "redis-unavailable", operation: `ACL SETUSER ${username}: ${error instanceof Error ? error.message : String(error)}` } };
    }
  },
  delUser: async (username) => {
    try {
      await client.call("ACL", "DELUSER", username);
      return ok(undefined);
    } catch (error) {
      return { ok: false, error: { kind: "redis-unavailable", operation: `ACL DELUSER ${username}: ${error instanceof Error ? error.message : String(error)}` } };
    }
  },
});

const unreached = (): never => { throw new Error("an unbrokered run makes no identity egress"); };
const NO_EGRESS: IdentityTransports = {
  realmToken: { post: unreached }, entraToken: { post: unreached }, entraJwks: unreached, graph: { request: unreached },
};

/** A review gate after a draft: parks once, then completes when approved. */
const reviewDag = (): DagDef => {
  const draft = createFetchNode({
    id: "draft",
    inputSchema: z.unknown(),
    outputSchema: z.string(),
    fetch: async () => ok("draft-out"),
  });
  const review = withHumanReview(createFetchNode({
    id: "review",
    inputSchema: z.string(),
    outputSchema: z.string(),
    fetch: async () => ok("review-out"),
  }), { prompt: "Approve the draft?" });
  return defineDag({
    id: "wakeup-acl",
    nodes: { draft, review },
    edges: [{ from: DAG_INPUT, to: "draft" }, { from: "draft", to: "review" }],
    outputNodeId: "review",
  });
};

const waitFor = async (pred: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the HITL run");
    await Bun.sleep(20);
  }
};

describe.skipIf(!redisUrl)("HITL wakeup under a real tenant Redis ACL user (ADR-0145)", () => {
  let admin: Redis;
  let credential: AppliedAclCredential;

  beforeAll(async () => {
    admin = new Redis(redisUrl!, { maxRetriesPerRequest: 1, lazyConnect: true });
    await admin.connect();
    await admin.call("ACL", "DELUSER", aclUsername(TENANT)).catch(() => {});
    await admin.del(...await admin.keys(`fugue:${TENANT}:*`)).catch(() => {});
    await admin.del(...await admin.keys(`bull:${hitlQueueName(TENANT)}:*`)).catch(() => {});
    credential = unwrap(await apply(realAclAdmin(admin), TENANT, {
      generateRandomBytes: () => crypto.getRandomValues(new Uint8Array(32)),
    }));
  });

  afterAll(async () => {
    if (admin === undefined) return;
    await admin.call("ACL", "DELUSER", aclUsername(TENANT)).catch(() => {});
    await admin.del(...await admin.keys(`fugue:${TENANT}:*`)).catch(() => {});
    await admin.del(...await admin.keys(`bull:${hitlQueueName(TENANT)}:*`)).catch(() => {});
    await admin.quit().catch(() => {});
  });

  it("enqueues, wakes, approves, and completes through the tenant's ACL user while purging reclaims both keyspaces", async () => {
    const scoped = unwrap(await createRedisConnectivity(redisUrl!, credential));
    const wakeupBackend = await createRedisWakeupBackend({
      redisUrl: redisUrl!,
      aclCredential: credential,
      tenant: TENANT,
      logger: SILENT_LOGGER,
      timing: { pollSec: 0.05, promoteEveryMs: 20, backoffMs: () => 20, errorPauseMs: 20 },
    });
    const config = makeConfig({ REDIS_URL: redisUrl!, HITL_LOCK_TTL_SEC: "300" });
    const wiring = unwrap(composeRunAuthorityWiring({
      config,
      catalog: unwrap(parseCapabilityCatalog({})),
      redis: scoped.redis,
      routedTenant: TENANT,
      transports: NO_EGRESS,
      logger: SILENT_LOGGER,
      tracer: noopTracer,
      audit: SILENT_LOGGER,
      now: () => epochMsOf(Date.now()),
    }));
    const dag = reviewDag();
    const registered = registeredMapDag(dag, TENANT);
    const notices: unknown[] = [];
    const { service, runQueue } = composeHitlRunService(
      {
        config,
        sharedInfra: mappedHostInfra(scoped.redis),
        routedTenant: TENANT,
        runAuthority: wiring,
        audit: SILENT_LOGGER,
        getHostState: () => ({
          phase: "ready",
          registry: freeze([registered], gitSha("abc1234"), 1),
          lastSyncAt: 1,
          lastSyncSha: gitSha("abc1234"),
        }),
      },
      wakeupBackend,
      { notify: async (notice) => { notices.push(notice); return ok(undefined); } },
    );

    let worker: ReturnType<typeof runQueue.startWorker> | undefined;
    try {
      const id: RunId = makeRunId(`run-${crypto.randomUUID()}`);
      const admitted = unwrap(await wiring.admitRunAuthority({ kind: "admin" }, registered, { kind: "absent" }, id));
      expect((await service.startRun(admitted, { query: "go" })).ok).toBe(true);

      // The wakeup is a list in the tenant's own keyspace, never a bull:* key.
      const readyKey = `fugue:${TENANT}:hitl:wakeup:${hitlQueueName(TENANT)}:ready`;
      expect(await admin.keys(readyKey)).toEqual([readyKey]);
      expect(await admin.keys(`bull:${hitlQueueName(TENANT)}:*`)).toEqual([]);

      worker = runQueue.startWorker(service.processRun, { concurrency: 1 });
      await waitFor(async () => notices.length === 1 && (await service.getRun(id)).ok);
      const parked = unwrap(await service.getRun(id))?.record.status;
      expect(parked?.kind).toBe("suspended");
      expect(await admin.keys(`fugue:${TENANT}:hitl:wakeup:*`)).toEqual([]);
      expect(await admin.keys(`bull:${hitlQueueName(TENANT)}:*`)).toEqual([]);

      const approved = await service.recordApproval(id, {
        channel: "http",
        identity: { kind: "admin" },
        gate: { kind: "named", nodeId: "review" as NodeId },
        action: { kind: "approve" },
      });
      expect(approved.ok).toBe(true);
      if (approved.ok) expect(approved.value.outcome).toBe("accepted");

      await waitFor(async () => {
        if (!(await service.getRun(id)).ok) return false;
        return unwrap(await service.getRun(id))?.record.status.kind === "completed";
      });
      expect(unwrap(await service.getRun(id))?.record.status).toEqual({ kind: "completed", output: "review-out" });
      expect(await admin.keys(`bull:${hitlQueueName(TENANT)}:*`)).toEqual([]);
    } finally {
      await worker?.close(0);
      await wakeupBackend.close();
      await scoped.disconnect();
    }

    // Seed a legacy BullMQ key: deregistration reclaims it with the tenant keyspace.
    await admin.set(`bull:${hitlQueueName(TENANT)}:id`, "legacy");
    expect(await admin.keys(`fugue:${TENANT}:*`).then((keys) => keys.length)).toBeGreaterThan(0);

    const adminConnectivity = unwrap(await createRedisConnectivity(redisUrl!));
    try {
      const purged = unwrap(await purgeTenantKeyspace(adminConnectivity.redis, TENANT));
      expect(purged).toBeGreaterThan(0);
      expect(await admin.keys(`fugue:${TENANT}:*`)).toEqual([]);
      expect(await admin.keys(`bull:${hitlQueueName(TENANT)}:*`)).toEqual([]);
    } finally {
      await adminConnectivity.disconnect();
    }
  }, 30_000);
});
