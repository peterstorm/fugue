/**
 * A run parked awaiting re-authorization while holding no delegated authority
 * is ONE internal invariant breach wherever the HITL service reaches it
 * (service.ts): only a user-delegated run has a window an initiator can
 * re-authorize, so no admission or settle parks any other. Every reader of
 * that record agrees, for every non-delegated authority (unbrokered, an
 * app-only agent run, an app-only user run):
 *
 *   - the status poll and an approval are refused internal-invariant-violated,
 *     logged, no audience asked;
 *   - a presentation is refused the same way before any verification,
 *     logged and never audited;
 *   - woken, or parked by a slice, the run settles failed as that breach
 *     (never authority-unavailable{reauthorization-required} naming the agent),
 *     logged, never audited as an expired window, and ended so its authority
 *     is released.
 */

import { describe, expect, test } from "bun:test";
import { DAG_INPUT, createTransformNode, defineDag, EXECUTOR_NODE_ID, ok, toJson, runId as mkRunId } from "@fuguejs/framework";
import type { DagId, FrameworkError, NodeId, RunId, Result } from "@fuguejs/framework";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import { z } from "zod";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../../hitl/adapters/run-store.js";
import { createHitlRunService } from "../../hitl/service.js";
import type { HitlRunService } from "../../hitl/service.js";
import type { RunExecOutcome, RunLease } from "../../hitl/ports.js";
import type { QueuedRunRecord } from "../../hitl/types.js";
import { tryRunTimestampMs } from "../../hitl/types.js";
import { markTeam } from "../../domain/auth.js";
import type { AgentClientId } from "../../domain/auth.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { accessOf, unbrokeredAccessOf } from "../../domain/run-access.js";
import type { RunAuthority } from "../../domain/run-authority-contract.js";
import type { AwaitingReauthorizationStatus, HitlRunEnding } from "../../domain/delegated-custody-contract.js";
import { durationOfSeconds } from "../../domain/duration.js";
import { parseEntraPrincipal } from "../../domain/entra-guid.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import { tenantId } from "../../domain/tenant.js";
import type { LogPort } from "../../ports.js";

const unwrap = <T, E>(result: Result<T, E>, what: string): T => {
  if (!result.ok) throw new Error(`${what}: ${JSON.stringify(result.error)}`);
  return result.value;
};

const NOW_MS = 1_000;
const AGENT = "agent-app-only" as AgentClientId;
const OWNER_TEAM = markTeam("test-team");
const DAG_ID = "parked-dag" as DagId;
const NODE = "only" as NodeId;
const MAIL_SEND = "msgraph:mail.send";

const PARKED: AwaitingReauthorizationStatus = { kind: "awaiting-reauthorization", nodeId: NODE, capability: MAIL_SEND, reason: "refused" };

/** An app-only run's access: mail.send under `app`, classified by the production catalog owner. */
const APP_ACCESS = (() => {
  const catalog = unwrap(parseCapabilityCatalog({ [MAIL_SEND]: { authority: "app", resource: "graph" } }), "catalog");
  const access = accessOf(unwrap(classifyCapabilities(catalog, [{ nodeId: NODE, capability: MAIL_SEND }]), "classification"));
  if (access.kind !== "app") throw new Error("an app capability's access is app");
  return access;
})();

const INITIATOR = {
  realmSub: unwrap(parseRealmSubject("bob"), "realm subject"),
  entra: unwrap(parseEntraPrincipal({ oid: "0b0b0b0b-0000-4000-8000-00000000000b", tid: "0c0c0c0c-0000-4000-8000-00000000000c" }), "entra principal"),
};

/** Every authority but user-delegated: none has a re-authorization window. */
const NON_DELEGATED: readonly (readonly [string, RunAuthority])[] = [
  ["unbrokered", { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) }],
  ["an app-only agent run", { kind: "agent", agentClientId: AGENT, access: APP_ACCESS }],
  ["an app-only user run", { kind: "user-app", agentClientId: AGENT, initiator: INITIATOR, access: APP_ACCESS }],
];

/** The breach as the failed run record carries it. */
const PARKED_WITHOUT_DELEGATION_FAILURE: FrameworkError = {
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: "host invariant violated: a run awaiting re-authorization holds no delegated authority",
};

/** A framework-authored checkpoint for a one-node DAG, so a worker pass reaches the executor. */
const seededCheckpoint = (): string => {
  const only = createTransformNode({ id: NODE, inputSchema: z.unknown(), outputSchema: z.unknown(), transform: () => ok(undefined) });
  const dag = defineDag({ id: DAG_ID, nodes: { only }, edges: [{ from: DAG_INPUT, to: "only" }], outputNodeId: "only" });
  const compiled = unwrap(compileDagToMachine(dag, null), "compile");
  return toJson({ state: compiled.initialState, context: persistDagContext(compiled.initialContext, dag, null) });
};

type LogLine = { readonly level: string; readonly msg: string; readonly data: Record<string, unknown> | undefined };

const recording = (): { readonly port: LogPort; readonly lines: LogLine[] } => {
  const lines: LogLine[] = [];
  return {
    lines,
    port: {
      info: (msg, data) => { lines.push({ level: "info", msg, data }); },
      warn: (msg, data) => { lines.push({ level: "warn", msg, data }); },
      error: (msg, data) => { lines.push({ level: "error", msg, data }); },
    },
  };
};

const unreached = (name: string) => async (): Promise<never> => {
  throw new Error(`${name} must not be reached for a parked run without delegation`);
};

/** The service over the in-memory run store, with a run of `authority` created and leased; nothing else is reachable. */
const worldOf = (authority: RunAuthority, executorOutcome?: RunExecOutcome) => {
  const leases = createInMemoryRunLeaseAuthority();
  const store = createInMemoryRunStore(leases, () => NOW_MS);
  const logger = recording();
  const audit = recording();
  const audiencesAsked: AgentClientId[] = [];
  const verified: RunId[] = [];
  const ended: (readonly [RunId, HitlRunEnding])[] = [];
  const service: HitlRunService = createHitlRunService({
    runStore: store,
    runQueue: { enqueue: async () => ok(undefined), isHeld: async () => ok(false) },
    decisions: {
      preparePending: unreached("preparePending"),
      markNotified: unreached("markNotified"),
      resolvePending: unreached("resolvePending"),
      getOpening: unreached("getOpening"),
      getDecision: unreached("getDecision"),
      clear: unreached("clear"),
      close: unreached("close"),
    },
    notifier: { notify: unreached("notify") },
    executor: {
      seedCheckpoint: unreached("seedCheckpoint"),
      run: executorOutcome === undefined ? unreached("executor.run") : async () => ok(executorOutcome),
    },
    clock: () => NOW_MS,
    runAuthority: {
      lifecycle: {
        establishForRecord: unreached("establishForRecord"),
        reauthorize: unreached("reauthorize"),
        endRun: async (runId, ending) => {
          ended.push([runId, ending]);
          return { kind: "released" };
        },
      },
      verifyReauthorization: async (bound) => {
        verified.push(bound.runId);
        throw new Error("no presentation for a run without delegation may be verified");
      },
      delegatedAudience: (agent) => {
        audiencesAsked.push(agent);
        return { kind: "delegation-unconfigured" };
      },
    },
    runTtl: durationOfSeconds(3_600),
    tenant: unwrap(tenantId("acme"), "tenant"),
    logger: logger.port,
    audit: audit.port,
  });

  const create = async (runId: RunId): Promise<RunLease> => {
    const at = unwrap(tryRunTimestampMs(NOW_MS), "timestamp");
    const record: QueuedRunRecord = {
      runId,
      dagId: DAG_ID,
      ownerTeam: OWNER_TEAM,
      input: null,
      authority,
      status: { kind: "queued" },
      checkpoint: seededCheckpoint(),
      createdAtMs: at,
      updatedAtMs: at,
    };
    unwrap(await store.create(record), "create");
    return leases.acquire(runId, "test-worker");
  };

  /** A run of `authority` parked awaiting re-authorization through the store's own LC-2 writes. */
  const parked = async (runId: RunId): Promise<RunId> => {
    const lease = await create(runId);
    unwrap(await store.setStatus(lease, { kind: "running" }), "running");
    unwrap(await store.setStatus(lease, PARKED), "parked");
    return runId;
  };

  const statusOf = (runId: RunId) => store._runs.get(runId)?.status;
  const delegationAudits = () => audit.lines.filter((l) => l.msg === "delegation-reauthorization");
  const pass = async (runId: RunId) => unwrap(await service.processRun(leases.acquire(runId, "waking-worker")), "processRun");

  return { service, logger, audiencesAsked, verified, ended, create, parked, statusOf, delegationAudits, pass };
};

/** Settled failed as the breach (never authority-unavailable naming the agent), logged, not audited as expired, and ended once. */
const expectSettledAsBreach = (world: ReturnType<typeof worldOf>, id: RunId): void => {
  expect(world.statusOf(id)).toEqual({ kind: "failed", error: PARKED_WITHOUT_DELEGATION_FAILURE });
  expect(world.logger.lines).toContainEqual({
    level: "error",
    msg: "hitl: a run awaiting re-authorization holds no delegated authority — settling it failed",
    data: { runId: id },
  });
  expect(world.delegationAudits()).toEqual([]);
  expect(world.ended).toEqual([[id, { outcome: "failed" }]]);
};

describe("a parked run holding no delegated authority is one invariant breach at every site", () => {
  for (const [name, authority] of NON_DELEGATED) {
    describe(name, () => {
      test("its status poll is refused internal-invariant-violated and logged with the breach, no audience asked", async () => {
        const world = worldOf(authority);
        const id = await world.parked(mkRunId("poll"));

        const polled = await world.service.getRun(id);

        expect(polled.ok ? undefined : polled.error).toEqual({
          kind: "internal-invariant-violated",
          message: "a run awaiting re-authorization holds no delegated authority",
          context: { runId: id },
        });
        expect(world.logger.lines).toEqual([
          {
            level: "error",
            msg: "hitl: run status poll failed",
            data: {
              runId: id,
              error: "internal-invariant-violated",
              message: "internal invariant violated: a run awaiting re-authorization holds no delegated authority",
            },
          },
        ]);
        expect(world.audiencesAsked).toEqual([]);
      });

      test("an approval is refused internal-invariant-violated, logged and never audited", async () => {
        const world = worldOf(authority);
        const id = await world.parked(mkRunId("approve"));

        const approved = await world.service.recordApproval(id, {
          channel: "http",
          identity: { kind: "admin" },
          gate: { kind: "current" },
          action: { kind: "approve" },
        });

        expect(approved.ok ? undefined : approved.error.kind).toBe("internal-invariant-violated");
        expect(world.logger.lines.map((l) => l.msg)).toEqual(["hitl: approval attempt failed before its outcome was decided — not audited"]);
        expect(world.audiencesAsked).toEqual([]);
      });

      test("a presentation is refused internal-invariant-violated before any verification, logged and never audited", async () => {
        const world = worldOf(authority);
        const id = await world.parked(mkRunId("present"));

        const presented = await world.service.reauthorizeRun(id, { identity: { kind: "admin" }, header: { kind: "absent" } });

        expect(presented.ok ? undefined : presented.error.kind).toBe("internal-invariant-violated");
        expect(world.verified).toEqual([]);
        expect(world.delegationAudits()).toEqual([]);
        expect(world.statusOf(id)).toEqual(PARKED);
        expect(world.logger.lines.map((l) => l.msg)).toEqual(["hitl: re-authorization failed before its outcome was decided — not audited"]);
      });

      test("woken, it settles failed as the breach, never authority-unavailable, logged, not audited as expired, and ended", async () => {
        const world = worldOf(authority);
        const id = await world.parked(mkRunId("woken"));

        await world.pass(id);

        expectSettledAsBreach(world, id);
      });

      test("parked by a slice, it settles failed as the breach the same way, with no notice", async () => {
        const world = worldOf(authority, PARKED);
        const id = mkRunId("slice-parked");
        await world.create(id);

        await world.pass(id);

        expectSettledAsBreach(world, id);
      });
    });
  }
});
