/**
 * Real host executor + Redis run store over the real unbrokered run-authority
 * wiring: the record's authority is the wiring's own admission of the admin's
 * run, and every slice executes inside its `withRecordedAuthority`. Queue
 * acquisition is test-owned, not BullMQ.
 */
import Redis from "ioredis";
import { z } from "zod";
import { DAG_INPUT, DEFAULT_FAN_CONCURRENCY_CAP, createFetchNode, createMapNode, createTransformNode, defineDag, nodeId, noopTracer, ok, runId, withHumanReview } from "@fuguejs/framework";
import type { HumanAction, NodeId, Result } from "@fuguejs/framework";
import { createRedisConnectivity, requireHitlRedisPort } from "../../adapters/redis-connectivity.js";
import { composeRunAuthorityWiring } from "../../adapters/run-authority-wiring.js";
import { parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { parseHostConfig } from "../../domain/config.js";
import { epochMsOf } from "../../domain/duration.js";
import { boundAuthorityOf } from "../../domain/bound-authority.js";
import type { IdentityTransports } from "../../domain/run-authority-contract.js";
import { tenantId } from "../../domain/tenant.js";
import { createRunExecutor } from "../../hitl/adapters/run-executor.js";
import { createRedisRunStore } from "../../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../../hitl/ports.js";
import { createDeliveredDecisions, makeRunStoreJobLike } from "../../hitl/run-store-job.js";
import { tryRunTimestampMs, type DecidedAction } from "../../hitl/types.js";
import { mappedHostInfra, registeredMapDag, RUN_RETENTION_SEC } from "./mapped-host.js";
import { SILENT_LOGGER } from "./run-authority-fakes.js";

const args = z.tuple([z.string(), z.string(), z.enum(["resume", "changed", "same", "fan", "committed"]), z.enum(["interrupt", "finish"])]).parse(process.argv.slice(2));
const [tenantName, rawRun, scenario, mode] = args;
const unwrap = <T, E>(result: Result<T, E>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const redisUrl = z.string().min(1).safeParse(process.env.REDIS_URL);
if (!redisUrl.success) {
  // The harness's named refusal (mapped-process-resume.test.ts pins this line and code): never a substitute store.
  console.error("mapped-resume-worker: REDIS_URL is unset; refusing to run without a real Redis");
  process.exit(78);
}
const url = redisUrl.data;
const tenant = unwrap(tenantId(tenantName));
const id = runId(rawRun);
const connected = unwrap(await createRedisConnectivity(url));
const observer = new Redis(url);
const markerPrefix = `fugue:${tenant}:acceptance:${id}`;
const externalCallsKey = `${markerPrefix}:calls`;
const scopeKey = `${markerPrefix}:scope`;
const reviewKey = `${markerPrefix}:reviews`;
const reroutedKey = `${markerPrefix}:rerouted`;
const increment = async (key: string, field: string) => {
  const count = await observer.hincrby(key, field, 1);
  await observer.expire(key, RUN_RETENTION_SEC);
  return count;
};
const barrier = async (kind: "prefix" | "epoch-committed", epoch: number): Promise<void> => {
  process.send?.({ kind, epoch });
  await new Promise<void>(() => {});
};
const child = defineDag({
  id: "mapped-child",
  nodes: { step: createFetchNode({
    id: "step", inputSchema: z.number(), outputSchema: z.number(),
    fetch: async (n) => {
      const epoch = await observer.exists(reroutedKey);
      await increment(externalCallsKey, `${epoch}:${n}`);
      const targetEpoch = scenario === "resume" ? 0 : 1;
      const blockedValue = scenario === "changed" && epoch === 1 ? 11 : 3;
      // Sequential fan has acknowledged saves 0 and 1 before entering index 2.
      if (mode === "interrupt" && epoch === targetEpoch && n === blockedValue) await barrier("prefix", epoch);
      return ok(n * 2);
    },
  }) }, edges: [{ from: DAG_INPUT, to: "step" }], outputNodeId: "step",
});
const scope = createFetchNode({
  id: "scope", inputSchema: z.object({}), outputSchema: z.object({ items: z.array(z.number()) }),
  fetch: async () => {
    const visit = await increment(scopeKey, "visits");
    return ok({ items: (scenario === "changed" || scenario === "committed") && visit > 1 ? [9, 10, 11, 12] : [1, 2, 3, 4] });
  },
});
const fan = createMapNode({
  id: "fan", inputSchema: z.object({ items: z.array(z.number()) }), outputSchema: z.array(z.number()),
  widthFrom: "items", maxWidth: 4, child, childOutputSchema: z.number(), reduce: (xs) => ok([...xs]),
});
const review = withHumanReview(createTransformNode({
  id: "review", inputSchema: z.array(z.number()), outputSchema: z.array(z.number()), transform: (xs) => ok(xs),
}), { prompt: "Gather then review" });
const dag = defineDag({
  id: "mapped-root", nodes: { scope, fan, review },
  edges: [{ from: DAG_INPUT, to: "scope" }, { from: "scope", to: "fan" }, { from: "fan", to: "review" }], outputNodeId: "review",
});
const registered = registeredMapDag(dag, tenantName);
const unreached = (): never => {
  throw new Error("an unbrokered wiring makes no identity egress");
};
const noEgress: IdentityTransports = { realmToken: { post: unreached }, entraToken: { post: unreached }, entraJwks: unreached, graph: { request: unreached } };
const config = unwrap(parseHostConfig({
  DAGS_REPO_URL: "https://github.com/test/dags.git", DAGS_LOCAL_PATH: "/tmp/test-dags", REDIS_URL: url, PORT: "8080",
  LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test-key", ADMIN_TOKEN: "test-admin-token-long-enough",
}));
const wiring = unwrap(composeRunAuthorityWiring({
  config, catalog: unwrap(parseCapabilityCatalog({})), redis: connected.redis, routedTenant: tenant,
  transports: noEgress, logger: SILENT_LOGGER, tracer: noopTracer, audit: SILENT_LOGGER, now: () => epochMsOf(Date.now()),
}));
const authority = createRunLeaseAuthority();
const store = createRedisRunStore(requireHitlRedisPort(connected.redis), tenant, { ttlSec: RUN_RETENTION_SEC }, authority.verifier);
const executor = createRunExecutor({
  sharedInfra: mappedHostInfra(connected.redis), getRegisteredDag: (requested) => requested === dag.id ? registered : undefined,
  tenant, runRetentionTtlSec: RUN_RETENTION_SEC, fanConcurrencyCap: DEFAULT_FAN_CONCURRENCY_CAP,
  runAuthority: wiring.lifecycle,
});
try {
  let record = unwrap(await store.get(id));
  if (record === null) {
    const now = unwrap(tryRunTimestampMs(Date.now()));
    const admitted = unwrap(await wiring.admitRunAuthority({ kind: "admin" }, registered, { kind: "absent" }, id));
    if (admitted.plan.kind === "user-delegated-pending") throw new Error("An unbrokered admission is decided");
    unwrap(await store.create({
      runId: id, dagId: registered.id, ownerTeam: registered.team, input: {}, authority: admitted.plan,
      status: { kind: "queued" }, checkpoint: unwrap(await executor.seedCheckpoint(registered.id, {})), createdAtMs: now, updatedAtMs: now,
    }));
    record = unwrap(await store.get(id));
  }
  if (record === null) throw new Error("Run publication missing");
  // The harness controls acquisition/replacement; production store still checks
  // its issued lease and the actual Redis owner token + execution fence.
  const owner = crypto.randomUUID();
  const signal = new AbortController().signal;
  await observer.set(`fugue:${tenant}:hitl:lock:${id}`, owner, "EX", RUN_RETENTION_SEC);
  const lease = authority.issuer.issue(id, owner, signal);
  // The harness's review hook stands in for the service's: it delivers the
  // admin's decision of each gate, which the job records with the checkpoint
  // past that gate (FR-028).
  const delivered = createDeliveredDecisions();
  const job = unwrap(makeRunStoreJobLike(store, lease, record, delivered));
  const decide = (gate: NodeId, action: DecidedAction): HumanAction => {
    delivered.deliver(gate, { channel: "http", approver: { kind: "admin" }, action, decidedAtMs: epochMsOf(Date.now()) });
    return action;
  };
  const outcome = await executor.run({
    runId: id, dagId: registered.id, input: {}, authority: boundAuthorityOf(record), signal, job,
    onHumanReview: async ({ nodeId: gate, output }) => {
      const visit = await increment(reviewKey, "visits");
      await observer.hset(reviewKey, `output:${visit}`, JSON.stringify(output));
      if (scenario !== "resume" && visit === 1) return decide(gate, { kind: "reroute", targetNodeId: nodeId(scenario === "fan" ? "fan" : "scope") });
      return decide(gate, { kind: "approve" });
    },
    onDecisionConsumed: async () => {
      await observer.set(reroutedKey, "1", "EX", RUN_RETENTION_SEC);
      if (scenario === "committed" && mode === "interrupt") await barrier("epoch-committed", 1);
    },
  });
  process.send?.({ kind: "outcome", outcome });
} finally {
  await connected.disconnect();
  await observer.quit();
}
