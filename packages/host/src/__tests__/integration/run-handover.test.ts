/** REDIS_URL enables this: one host stops in the middle of a run and another carries on, over real BullMQ. */
import { describe, expect, it } from "bun:test";
import Redis from "ioredis";
import { err, ok, runId } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { createBullMQBackend } from "@fuguejs/framework/bullmq";
import { createRedisConnectivity, requireHitlRedisPort } from "../../adapters/redis-connectivity.js";
import type { HostError } from "../../domain/host-error.js";
import { createRunQueue, hitlQueueName } from "../../hitl/adapters/run-queue.js";
import { createRunLeaseAuthority } from "../../hitl/ports.js";
import type { RunLease } from "../../hitl/ports.js";
import { mkTenant } from "../fixtures/host-boot-fakes.js";

const redisUrl = process.env.REDIS_URL;
/** Far longer than the test: the second host may not be waiting for the first one's lease to run out. */
const LOCK_TTL_SEC = 300;

type Slice = (lease: RunLease) => Promise<Result<void, HostError>>;

const hostOn = async (url: string, tenant: ReturnType<typeof mkTenant>, slice: Slice) => {
  const connected = await createRedisConnectivity(url);
  if (!connected.ok) throw new Error(connected.error.kind);
  const backend = createBullMQBackend(url);
  const runs = createRunQueue({
    backend,
    redis: requireHitlRedisPort(connected.value.redis),
    leaseIssuer: createRunLeaseAuthority().issuer,
    tenant,
    lockTtlSec: LOCK_TTL_SEC,
  });
  const worker = runs.startWorker(slice);
  return {
    queue: runs.queue,
    worker,
    dispose: async () => {
      await worker.close(0);
      await backend.close();
      await connected.value.disconnect();
    },
  };
};

describe.skipIf(!redisUrl)("run handover — real Redis and BullMQ", () => {
  it("a stopping host gives a slow run to the next host at once", async () => {
    const tenant = mkTenant(`handover-${crypto.randomUUID().slice(0, 8)}`);
    const run = runId(`run-${crypto.randomUUID()}`);
    const started = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const stopping = await hostOn(redisUrl!, tenant, async ({ signal }) => {
      started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return err({ kind: "run-lease-lost", runId: run });
    });
    let next: Awaited<ReturnType<typeof hostOn>> | undefined;
    try {
      expect(await stopping.queue.enqueue(run)).toEqual(ok(undefined));
      await started.promise;
      expect(await stopping.queue.isHeld(run)).toEqual(ok(true));

      next = await hostOn(redisUrl!, tenant, async () => {
        resumed.resolve();
        return ok(undefined);
      });
      await stopping.worker.close(100);
      await resumed.promise;
    } finally {
      await stopping.dispose();
      await next?.dispose();
      const redis = new Redis(redisUrl!);
      // This test's own tenant only.
      const keys = [...await redis.keys(`fugue:${tenant}:*`), ...await redis.keys(`bull:${hitlQueueName(tenant)}:*`)];
      if (keys.length > 0) await redis.del(...keys);
      await redis.quit();
    }
  }, 15_000);
});
