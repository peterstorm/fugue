/** REDIS_URL enables this: one host stops in the middle of a run and another carries on, over real Redis and BullMQ. */
import { describe, expect, it } from "bun:test";
import Redis from "ioredis";
import { z } from "zod";
import { DAG_INPUT, createFetchNode, defineDag, gitSha, noopTracer, ok, runId } from "@fuguejs/framework";
import type { DagDef, NodeContext, Result, RunId } from "@fuguejs/framework";
import { createBullMQBackend } from "@fuguejs/framework/bullmq";
import { createRedisConnectivity } from "../../adapters/redis-connectivity.js";
import { composeRunAuthorityWiring } from "../../adapters/run-authority-wiring.js";
import { composeHitlRunService } from "../../adapters/run-composition.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { epochMsOf } from "../../domain/duration.js";
import { freeze } from "../../domain/registry.js";
import type { IdentityTransports } from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant.js";
import { hitlQueueName } from "../../hitl/adapters/run-queue.js";
import { makeConfig, mkTenant } from "../fixtures/host-boot-fakes.js";
import { mappedHostInfra, registeredMapDag } from "../fixtures/mapped-host.js";
import { SILENT_LOGGER } from "../fixtures/run-authority-fakes.js";

const redisUrl = process.env.REDIS_URL;
/** Far longer than the test, so the next host can only get the run if the first one releases its lease. */
const LOCK_TTL_SEC = 300;

const unwrap = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

const unreached = (): never => { throw new Error("an unbrokered run makes no identity egress"); };
const NO_EGRESS: IdentityTransports = {
  realmToken: { post: unreached }, entraToken: { post: unreached }, entraJwks: unreached, graph: { request: unreached },
};

type Step = (ctx: NodeContext) => Promise<void>;

/** Two steps in a row, each recorded in `ran`; `slow` is the second one's body. */
const twoStepDag = (ran: string[], slow: Step): DagDef => {
  const step = (id: string, body: Step) => createFetchNode({
    id, inputSchema: z.unknown(), outputSchema: z.string(),
    fetch: async (_input, ctx) => {
      ran.push(id);
      await body(ctx);
      return ok(id);
    },
  });
  return defineDag({
    id: "handover",
    nodes: { first: step("first", async () => {}), slow: step("slow", slow) },
    edges: [{ from: DAG_INPUT, to: "first" }, { from: "first", to: "slow" }],
    outputNodeId: "slow",
  });
};

const hostOn = async (url: string, tenant: TenantId, dag: DagDef) => {
  const connected = unwrap(await createRedisConnectivity(url));
  const config = makeConfig({ REDIS_URL: url, HITL_LOCK_TTL_SEC: String(LOCK_TTL_SEC) });
  const wiring = unwrap(composeRunAuthorityWiring({
    config, catalog: unwrap(parseCapabilityCatalog({})), redis: connected.redis, routedTenant: tenant,
    transports: NO_EGRESS, logger: SILENT_LOGGER, tracer: noopTracer, audit: SILENT_LOGGER, now: () => epochMsOf(Date.now()),
  }));
  const registered = registeredMapDag(dag, tenant);
  const backend = createBullMQBackend(url);
  const { service, runQueue } = composeHitlRunService(
    {
      config, sharedInfra: mappedHostInfra(connected.redis), routedTenant: tenant, runAuthority: wiring, audit: SILENT_LOGGER,
      getHostState: () => ({ phase: "ready", registry: freeze([registered], gitSha("abc1234"), 1), lastSyncAt: 1, lastSyncSha: gitSha("abc1234") }),
    },
    backend,
    { notify: async () => ok(undefined) },
  );
  const worker = runQueue.startWorker(service.processRun, { concurrency: 1 });
  return {
    service,
    worker,
    start: async (id: RunId) =>
      unwrap(await service.startRun(unwrap(await wiring.admitRunAuthority({ kind: "admin" }, registered, { kind: "absent" }, id)), {})),
    statusOf: async (id: RunId) => unwrap(await service.getRun(id))?.record.status,
    dispose: async () => {
      await worker.close(0);
      await backend.close();
      await connected.disconnect();
    },
  };
};

const removeTenant = async (url: string, tenant: TenantId): Promise<void> => {
  const redis = new Redis(url);
  const keys = [...await redis.keys(`fugue:${tenant}:*`), ...await redis.keys(`bull:${hitlQueueName(tenant)}:*`)];
  if (keys.length > 0) await redis.del(...keys);
  await redis.quit();
};

const untilStopped: Step = async ({ signal }) => {
  await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
  throw new Error("stopped");
};

describe.skipIf(!redisUrl)("run handover — real Redis and BullMQ", () => {
  it("the next host resumes a run at once, from its last checkpoint", async () => {
    const tenant = mkTenant(`handover-${crypto.randomUUID().slice(0, 8)}`);
    const id = runId(`run-${crypto.randomUUID()}`);
    const slowStarted = Promise.withResolvers<void>();
    const [ranOnFirst, ranOnNext]: [string[], string[]] = [[], []];
    const stopping = await hostOn(redisUrl!, tenant, twoStepDag(ranOnFirst, (ctx) => { slowStarted.resolve(); return untilStopped(ctx); }));
    let next: Awaited<ReturnType<typeof hostOn>> | undefined;
    try {
      await stopping.start(id);
      await slowStarted.promise;
      // A sweep leaves the run alone while it is held.
      expect(await stopping.service.reconcileActiveRuns()).toEqual(ok([]));

      next = await hostOn(redisUrl!, tenant, twoStepDag(ranOnNext, async () => {}));
      await stopping.worker.close(50);
      while ((await next.statusOf(id))?.kind === "running") await Bun.sleep(20);

      expect(await next.statusOf(id)).toEqual({ kind: "completed", output: "slow" });
      expect(ranOnFirst).toEqual(["first", "slow"]);
      expect(ranOnNext).toEqual(["slow"]);
    } finally {
      await stopping.dispose();
      await next?.dispose();
      await removeTenant(redisUrl!, tenant);
    }
  }, 15_000);
});
