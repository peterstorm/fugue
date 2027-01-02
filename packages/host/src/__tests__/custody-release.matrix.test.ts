/**
 * INV-4 matrix: a run's custody is released at every ending by one lifecycle
 * owner, `adapters/run-authority-lifecycle.ts`.
 *
 * The owner rows run the real owner over the in-memory custody store
 * with a delegated plan established through the real establishDelegation (fake
 * realm and Entra transports, the real custody cipher). After each path
 * custody for the run is absent, the owner issued exactly one delete for it,
 * and the cause it logged is `releaseCauseOf` of that ending:
 *
 *   - sync: settled completed, failed or aborted; a rejected body
 *     (sync-ended{failed}); establishment failed with a failed or an
 *     ambiguous `put` (written, then answered Err), refused, or rejected
 *   - HITL: establishment failed, refused or with an ambiguous put; the
 *     record's persist failing or rejecting; endRun for every HitlRunEnding,
 *     `processing-abandoned` (IN-9) included
 *   - a slice and a re-authorization never release: custody stays held
 *   - a failing delete is `release-failed` with one error log naming runId and
 *     cause, no credential bytes, and nothing thrown
 *
 * A mutant owner that skips the delete, mis-derives the cause, swallows the
 * outcome or drops the log fails at least one row here.
 *
 * The sibling rows drive the real HITL service over the in-memory run store
 * and the real owner: startRun persists its record inside one
 * `establishForRecord` (custody held; a failed write or a refused
 * establishment released as abandoned), and processRun ends a run with one
 * `endRun` for every ending it folds: completed, failed, a thrown pass
 * (`processing-abandoned`, IN-9), a corrupt checkpoint and an evicted record.
 * A suspended slice and a run parked `awaiting-reauthorization` keep custody
 * held while its window is open; past the run deadline the sweep wakes it and
 * the wake settles it failed through one `endRun{failed}` (AD-13). The
 * route's sync rows run its one `withEstablishedAuthority` call over the real
 * owner. The re-authorization race rows (a presentation racing eviction or a
 * concurrent winner writes nothing) are INV-7's, in
 * custody-reestablishment.matrix.test.ts.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import {
  DAG_INPUT,
  createTransformNode,
  defineDag,
  frameworkError,
  gitSha,
  toJson,
  type NodeContext,
  dagId as dagIdOf,
  err,
  nodeId,
  nonEmptyString,
  ok,
  runId as runIdOf,
  type RunId,
} from "@fuguejs/framework";
import { markTeam } from "../domain/auth.js";
import type { DelegatedGrantFault } from "../domain/capability-authority-contract.js";
import { parseCapabilityCatalog } from "../domain/capability-catalog.js";
import { releaseCauseOf } from "../domain/custody-release.js";
import type { DelegatedAudienceAnswer, EstablishFn, HitlRunEnding, RunBracketEnding } from "../domain/delegated-custody-contract.js";
import { custodyBindingOf } from "../domain/delegated-custody.js";
import { durationOfMs, epochMsOf } from "../domain/duration.js";
import type { HostError } from "../domain/host-error.js";
import { delegatedBoundOf } from "../domain/run-authority.js";
import { unbrokeredAccessOf } from "../domain/run-access.js";
import type {
  BoundAuthority,
  RawCapabilityRequirement,
  RunAuthorityPlan,
  SyncRunEnding,
  UserDelegatedAuthority,
} from "../domain/run-authority-contract.js";
import { tenantId } from "../domain/tenant-id.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../hitl/adapters/run-store.js";
import { initCircuit } from "../domain/circuit-breaker.js";
import { initConcurrency, type ConcurrencyState } from "../domain/concurrency.js";
import type { RegisteredDag } from "../domain/registry.js";
import type { RunDagDeps } from "../http/handlers/run-dag.js";
import {
  CUSTODY_DEL_DOWN,
  custodyLifecycleWorld,
  delegatedGrantOf,
  delegatedPlanOf,
  refreshSecretOf,
  type CustodyFaults,
  type DelegationParty,
} from "./fixtures/custody-lifecycle-world.js";
import { fakeCustodyBackend } from "./fixtures/custody-store-contract.js";
import { agentOf, appAccessFor, audienceAnswerOf, delegatingLegOf, entraClientOf, entraTenantOf, initiatorOf, required } from "./fixtures/delegation-fixtures.js";
import { hitlServiceOf, parkRun, type AwaitingReauthorization } from "./fixtures/parked-run.js";
import { admittedOf, SILENT_LOGGER, UNMETERED } from "./fixtures/run-authority-fakes.js";
import { readyHostState, requestRun, runRouteApp } from "./fixtures/run-route.js";
import { parseReviewOpening } from "../hitl/types.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const T0 = 1_900_000_000_000;
const OPENING = required(parseReviewOpening("opening-1"), "review opening");
const WINDOW = durationOfMs(600_000);
/** A record write's failure; a custody operation's is the world's own (CUSTODY_*_DOWN). */
const REDIS_DOWN: HostError = { kind: "redis-unavailable", operation: "custody" };
const REFUSED: DelegatedGrantFault = { kind: "reauthorization-required", reason: "refused" };

const CATALOG = required(
  parseCapabilityCatalog({
    "msgraph:sites.read": { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All"] },
    "msgraph:mail.send": { authority: "app", resource: "graph" },
  }),
  "catalog",
);
const SITES_READ: RawCapabilityRequirement = { nodeId: nodeId("read-sites"), capability: "msgraph:sites.read" };
const MAIL_SEND: RawCapabilityRequirement = { nodeId: nodeId("send-mail"), capability: "msgraph:mail.send" };
const REQUIREMENTS = [SITES_READ, MAIL_SEND];

const ENTRA_TENANT = "00000000-0000-4000-8000-0000000000aa";

/** The one delegating party every run here belongs to. */
const PARTY: DelegationParty = {
  tenant: required(tenantId("acme"), "tenant"),
  agent: agentOf("agent-a"),
  agentEntra: entraClientOf("11111111-1111-4111-8111-111111111111"),
  entraTenant: entraTenantOf(ENTRA_TENANT),
  initiator: initiatorOf("realm-user-1", "00000000-0000-4000-8000-000000000001", ENTRA_TENANT),
  catalog: CATALOG,
  requirements: REQUIREMENTS,
  dag: { id: dagIdOf("dag-1"), team: markTeam("team-a") },
  admittedAtMs: T0,
  tokenExpiresAtMs: T0 + 3_600_000,
};
const { tenant: TENANT, agent: AGENT, agentEntra: AGENT_ENTRA, initiator: INITIATOR } = PARTY;

/** The owner's answer for the party's agent: its audience, with its delegating leg's tenant and scope. */
const AGENT_AUDIENCE: DelegatedAudienceAnswer = audienceAnswerOf(delegatingLegOf({ agent: AGENT, agentEntra: AGENT_ENTRA, entraTenant: PARTY.entraTenant, maxSec: 300 }), AGENT_ENTRA);

/** The grant a re-authorization presents: a verified presentation of the initiator's token. */
const GRANT = delegatedGrantOf(PARTY, "user-token-1");

type PlanKind = RunAuthorityPlan["kind"];

const APP_ACCESS = appAccessFor(CATALOG, [MAIL_SEND]);

/** One plan of every kind admission decides, keyed by the production union: a plan kind it gains fails to compile until listed. */
const PLANS: { readonly [K in PlanKind]: Extract<RunAuthorityPlan, { readonly kind: K }> } = {
  "user-delegated-pending": delegatedPlanOf(PARTY),
  "user-app": { kind: "user-app", agentClientId: AGENT, initiator: INITIATOR, access: APP_ACCESS },
  agent: { kind: "agent", agentClientId: AGENT, access: APP_ACCESS },
  unbrokered: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf(REQUIREMENTS) },
};
const PLAN_KINDS: readonly PlanKind[] = Object.values(PLANS).map(({ kind }) => kind);

/** A run of `kind` admitted for the party's DAG under `id`. */
const admittedPlan = (kind: PlanKind, id = `run-${kind}`) => admittedOf(PARTY.dag, runIdOf(id), PLANS[kind]);

// ── The world: the real owner over the custody store fake ────────────────────

/** The world's fault knobs, and an establishment in place of the real one. */
type WorldOptions = CustodyFaults & { readonly establish?: EstablishFn };

/** The shared custody world over the store fake; the owner's clock ticks a second per read, the store's does not. */
const makeWorld = ({ establish, ...faults }: WorldOptions = {}) => {
  let current = T0;
  return custodyLifecycleWorld({
    party: PARTY,
    backend: fakeCustodyBackend(TENANT),
    maxSec: 300,
    now: () => {
      const t = epochMsOf(current);
      current += 1_000;
      return t;
    },
    storeNow: () => epochMsOf(current),
    faults,
    ...(establish === undefined ? {} : { establish }),
  });
};

type World = ReturnType<typeof makeWorld>;

/** The INV-4 postcondition: custody absent, exactly one delete for the run, and the logged cause derived from the ending. */
const expectReleased = (world: World, runId: RunId, ending: RunBracketEnding): void => {
  expect(world.atRest().size).toBe(0);
  expect(world.releases).toEqual([runId]);
  expect(world.causes()).toEqual([releaseCauseOf(ending)]);
  expect(world.logs.filter(({ level }) => level === "error")).toEqual([]);
};

/** IN-34: an establishment fault other than a custody defect is logged once, at warn, naming the run and its fault. */
const expectWarnedOnce = (world: World, runId: RunId): void => {
  const warned = world.logs.filter(({ level }) => level === "warn").map(({ data }) => data);
  expect(warned.map((data) => data?.["runId"])).toEqual([runId]);
  const fault: unknown = warned[0]?.["fault"];
  const faultKind = typeof fault === "object" && fault !== null && "kind" in fault ? fault.kind : undefined;
  expect(typeof faultKind).toBe("string");
  expect(faultKind).not.toBe("custody-defect");
};

/** A delegated run recorded through establishForRecord: custody held, the bound the record would persist. */
const recordedDelegated = (world: World, id = "run-recorded"): Promise<BoundAuthority<UserDelegatedAuthority>> =>
  world.recorded(runIdOf(id), WINDOW);

const isHeld = async (world: World, bound: BoundAuthority<UserDelegatedAuthority>): Promise<boolean> =>
  required(await world.store.get(custodyBindingOf(bound)), "custody read").kind === "held";

/**
 * Every settled sync outcome and every HitlRunEnding outcome, keyed by the
 * production unions: an outcome either gains fails to compile until listed,
 * so the rows iterating them cannot silently skip it.
 */
const SYNC_OUTCOMES: { readonly [O in SyncRunEnding["outcome"]]: O } = { completed: "completed", failed: "failed", aborted: "aborted" };
const HITL_OUTCOMES: { readonly [O in HitlRunEnding["outcome"]]: O } = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  "corrupt-checkpoint": "corrupt-checkpoint",
  "record-evicted": "record-evicted",
  // IN-9: an executor or queue failure releases through the owner like any ending.
  "processing-abandoned": "processing-abandoned",
};
const syncOutcomeArb = fc.constantFrom(...Object.values(SYNC_OUTCOMES));

// ── Sync paths ───────────────────────────────────────────────────────────────

describe("INV-4 owner rows: the sync bracket", () => {
  test("every plan and every settled ending: custody held during the body, absent after, released by sync-ended{outcome}", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...PLAN_KINDS), syncOutcomeArb, async (kind, outcome) => {
        const world = makeWorld();
        const admitted = admittedPlan(kind);
        const during: [number, string][] = [];
        const result = await world.lifecycle.withEstablishedAuthority(admitted, WINDOW, async (run) => {
          during.push([world.atRest().size, run.kind]);
          return { ending: { outcome }, value: outcome };
        });

        expect(result).toEqual(ok(outcome));
        expect(during).toEqual([[kind === "user-delegated-pending" ? 1 : 0, kind === "unbrokered" ? "unbrokered" : "brokered"]]);
        expectReleased(world, admitted.runId, { kind: "sync-settled", ending: { outcome } });
      }),
      { numRuns: 30 },
    );
  });

  test("a rejected body is released as sync-ended{failed}, and the rejection propagates", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...PLAN_KINDS), async (kind) => {
        const world = makeWorld();
        const admitted = admittedPlan(kind);
        const boom = new Error(`body of ${kind} crashed`);
        await expect(
          world.lifecycle.withEstablishedAuthority(admitted, WINDOW, async () => {
            throw boom;
          }),
        ).rejects.toBe(boom);
        expectReleased(world, admitted.runId, { kind: "sync-rejected" });
      }),
      { numRuns: 8 },
    );
  });

  const failedEstablishments: readonly { readonly name: string; readonly options: WorldOptions; readonly reason: string }[] = [
    { name: "a failed put", options: { put: "fails" }, reason: "unreachable" },
    { name: "an ambiguous put (written, then Err)", options: { put: "ambiguous" }, reason: "unreachable" },
    { name: "a refused on-behalf-of exchange", options: { exchange: REFUSED }, reason: "refused" },
  ];

  for (const { name, options, reason } of failedEstablishments) {
    test(`establishment failed with ${name}: no body, released abandoned{sync, establish}, refused ${reason}`, async () => {
      const world = makeWorld(options);
      const admitted = admittedPlan("user-delegated-pending");
      let bodies = 0;
      const result = await world.lifecycle.withEstablishedAuthority(admitted, WINDOW, async () => {
        bodies += 1;
        return { ending: { outcome: "completed" }, value: undefined };
      });

      expect<unknown>(result).toEqual(err({ kind: "delegation-not-established", reason }));
      expect(bodies).toBe(0);
      expectReleased(world, admitted.runId, { kind: "abandoned", path: "sync", step: "establish" });
      expectWarnedOnce(world, admitted.runId);
    });
  }

  test("an establishment custody-defect is released abandoned{sync, establish}, refused defect and logged once at error", async () => {
    const world = makeWorld({ establish: async () => err({ kind: "custody-defect", fault: "undeclared" }) });
    const admitted = admittedPlan("user-delegated-pending");
    const result = await world.lifecycle.withEstablishedAuthority(admitted, WINDOW, async () => ({ ending: { outcome: "completed" }, value: 0 }));

    expect(result).toEqual(err({ kind: "delegation-not-established", reason: "defect" }));
    expect(world.atRest().size).toBe(0);
    expect(world.releases).toEqual([admitted.runId]);
    expect(world.causes()).toEqual([releaseCauseOf({ kind: "abandoned", path: "sync", step: "establish" })]);
    expect(world.logs.filter(({ level }) => level === "error").map(({ data }) => data)).toEqual([
      { runId: admitted.runId, fault: { kind: "custody-defect", fault: "undeclared" } },
    ]);
  });

  test("an establishment that rejects after writing custody is released abandoned{sync, establish}, then propagates", async () => {
    const boom = new Error("establishment threw after its write");
    const inner = makeWorld();
    const world = makeWorld({
      establish: async (admitted, window) => {
        await inner.lifecycle.establishForRecord(admitted, window, async () => ok(undefined));
        throw boom;
      },
    });
    const admitted = admittedPlan("user-delegated-pending");

    await expect(world.lifecycle.withEstablishedAuthority(admitted, WINDOW, async () => ({ ending: { outcome: "completed" }, value: 1 }))).rejects.toBe(boom);
    expect(world.releases).toEqual([admitted.runId]);
    expect(world.causes()).toEqual([releaseCauseOf({ kind: "abandoned", path: "sync", step: "establish" })]);
  });
});

// ── HITL paths ───────────────────────────────────────────────────────────────

describe("INV-4 owner rows: the HITL operations", () => {
  test.each(Object.values(HITL_OUTCOMES))("endRun(%s) releases the recorded run's custody by hitl-ended{outcome}", async (outcome) => {
    const world = makeWorld();
    const bound = await recordedDelegated(world);
    expect(await isHeld(world, bound)).toBe(true);

    expect(await world.lifecycle.endRun(bound.runId, { outcome })).toEqual({ kind: "released" });
    expect(await isHeld(world, bound)).toBe(false);
    expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome } });
  });

  test.each([
    ["a refused exchange", { exchange: REFUSED }],
    ["an ambiguous put", { put: "ambiguous" }],
    ["a failed put", { put: "fails" }],
  ] as [string, WorldOptions][])("record establishment failed with %s: nothing persisted, released abandoned{hitl, establish}", async (_name, options) => {
    const world = makeWorld(options);
    const admitted = admittedPlan("user-delegated-pending");
    let persists = 0;
    const result = await world.lifecycle.establishForRecord(admitted, WINDOW, async () => {
      persists += 1;
      return ok(undefined);
    });

    expect(result.ok).toBe(false);
    expect(persists).toBe(0);
    expectReleased(world, admitted.runId, { kind: "abandoned", path: "hitl", step: "establish" });
    expectWarnedOnce(world, admitted.runId);
  });

  test("record creation failed after establishment: persist-failed, released abandoned{hitl, persist}", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...PLAN_KINDS), async (kind) => {
        const world = makeWorld();
        const admitted = admittedPlan(kind);
        const result = await world.lifecycle.establishForRecord(admitted, WINDOW, async () => err(REDIS_DOWN));

        expect(result).toEqual(err({ kind: "persist-failed", error: REDIS_DOWN }));
        expectReleased(world, admitted.runId, { kind: "abandoned", path: "hitl", step: "persist" });
      }),
      { numRuns: 8 },
    );
  });

  test("a persist that rejects is released abandoned{hitl, persist}, then propagates", async () => {
    const world = makeWorld();
    const admitted = admittedPlan("user-delegated-pending");
    const boom = new Error("record write threw");
    await expect(
      world.lifecycle.establishForRecord(admitted, WINDOW, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expectReleased(world, admitted.runId, { kind: "abandoned", path: "hitl", step: "persist" });
  });

  test("a recorded run keeps custody: no slice, no re-authorization and no successful record write releases it", async () => {
    const world = makeWorld();
    const bound = await recordedDelegated(world);
    expect(await world.lifecycle.withRecordedAuthority(bound, REQUIREMENTS, async (run) => `slice-${run.kind}`)).toEqual(ok("slice-brokered"));
    required(await world.lifecycle.reauthorize(bound, GRANT), "re-authorization");

    expect(await isHeld(world, bound)).toBe(true);
    expect(world.releases).toEqual([]);
    expect(world.causes()).toEqual([]);
  });
});

// ── Sibling: the HITL service over the owner ─────────────────────────────────

type SliceBehavior = "completed" | "failed" | "suspended" | "throws";

/**
 * The real HITL service (parked-run.ts's hitlServiceOf) over the in-memory
 * run store and the world's real owner (`runAuthority: world.lifecycle`). The
 * executor counts its slices and answers `behavior`; nothing here holds a
 * custody store, so every release has to go through the owner's log.
 */
const hitlServiceOver = (world: World, behavior: SliceBehavior = "completed", options: { readonly createFails?: boolean } = {}) => {
  const leases = createInMemoryRunLeaseAuthority();
  const memory = createInMemoryRunStore(leases, () => T0);
  const runStore = options.createFails === true ? { ...memory, create: async () => err(REDIS_DOWN) } : memory;
  const woken: RunId[] = [];
  let slices = 0;
  /** The service's clock: a parked run's window is judged against it. */
  let now = T0;
  const service = hitlServiceOf({
    runStore,
    runQueue: { enqueue: async (id) => { woken.push(id); return ok(undefined); }, isHeld: async () => ok(false) },
    decisions: {
      preparePending: async () => ok({ kind: "notified", opening: OPENING }),
      markNotified: async () => ok(true),
      resolvePending: async () => ok({ kind: "not-pending" }),
      getOpening: async () => ok(null),
      getDecision: async () => ok(null),
      clear: async () => ok(undefined),
      close: async () => ok("undecided"),
    },
    notifier: { notify: async () => ok(undefined) },
    executor: {
      seedCheckpoint: async () => ok(SEEDED),
      run: async (req) => {
        slices += 1;
        expect(req.authority.runId).toBe(req.runId);
        switch (behavior) {
          case "completed":
            return ok({ kind: "completed", output: null });
          case "failed":
            return ok({ kind: "failed", error: { kind: "aborted", reason: "slice failed" } });
          case "suspended":
            return ok({ kind: "suspended", nodeId: SITES_READ.nodeId, prompt: nonEmptyString("approve?") });
          case "throws":
            throw new Error("executor contract violated");
          default:
            return behavior satisfies never;
        }
      },
    },
    clock: () => now,
    runAuthority: {
      lifecycle: world.lifecycle,
      verifyReauthorization: async () => {
        throw new Error("no row here presents a re-authorization");
      },
      delegatedAudience: (who) => (who === AGENT ? AGENT_AUDIENCE : { kind: "agent-unmapped", agentClientId: who }),
    },
    runTtl: WINDOW,
    tenant: TENANT,
    logger: SILENT_LOGGER,
    audit: SILENT_LOGGER,
  });
  return {
    service,
    runStore: memory,
    leases,
    woken,
    slices: () => slices,
    moveTo: (atMs: number): void => {
      now = atMs;
    },
  };
};

/** A checkpoint the real run-store job accepts: a one-node DAG's compiled seed, every run here starts from it. */
const SEEDED: string = (() => {
  const dag = defineDag({
    id: "dag-1",
    nodes: { only: createTransformNode({ id: "only", inputSchema: z.unknown(), outputSchema: z.unknown(), transform: (x) => ok(x) }) },
    edges: [{ from: DAG_INPUT, to: "only" }],
    outputNodeId: "only",
  });
  const compiled = required(compileDagToMachine(dag, null), "compiled seed DAG");
  return toJson({ state: compiled.initialState, context: persistDagContext(compiled.initialContext, dag, null) });
})();

type HitlRig = ReturnType<typeof hitlServiceOver>;

/** A delegated run started through the service: its record persisted inside the owner's establishForRecord. */
const startedDelegated = async (hitl: HitlRig, id: string): Promise<BoundAuthority<UserDelegatedAuthority>> => {
  const admitted = admittedPlan("user-delegated-pending", id);
  expect(await hitl.service.startRun(admitted, null)).toEqual(ok({ runId: admitted.runId }));
  const record = required(await hitl.runStore.get(admitted.runId), "run record read");
  if (record === null) throw new Error("the started run has no record");
  return required(delegatedBoundOf(record), "delegated bound");
};

/** The service's run recorded through the owner, parked `awaiting-reauthorization` through the store's real LC-2 writes. */
const parkedDelegated = async (hitl: HitlRig, id: string): Promise<BoundAuthority<UserDelegatedAuthority>> => {
  const bound = await startedDelegated(hitl, id);
  await parkRun({ runStore: hitl.runStore, lease: () => hitl.leases.acquire(bound.runId, "parking-worker"), parked: PARKED });
  hitl.woken.length = 0;
  return bound;
};

const PARKED: AwaitingReauthorization = {
  kind: "awaiting-reauthorization",
  nodeId: SITES_READ.nodeId,
  capability: SITES_READ.capability,
  reason: "custody-expired",
};

describe("INV-4 sibling rows: the HITL service's establishForRecord and endRun calls", () => {
  test("startRun persists the record inside establishForRecord: custody held, the record's authority is the established one, the run woken, nothing released", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await startedDelegated(hitl, "run-started");

    expect(bound.authority.kind).toBe("user-delegated");
    expect(bound.authority.delegation.runDeadlineMs).toBeGreaterThan(T0);
    expect(await isHeld(world, bound)).toBe(true);
    expect(hitl.woken).toEqual([bound.runId]);
    expect(world.releases).toEqual([]);
    expect(world.causes()).toEqual([]);
  });

  test("cancelling a run through the service ends it once through endRun{cancelled}: custody released, nothing executed", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await startedDelegated(hitl, "run-cancelled");

    const cancelled = await hitl.service.cancelRun(bound.runId, { kind: "admin" });

    expect(cancelled.ok && cancelled.value.outcome).toBe("accepted");
    expect(required(await hitl.service.getRun(bound.runId), "run view")?.record.status).toEqual({ kind: "cancelled" });
    expect(hitl.slices()).toBe(0);
    expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome: "cancelled" } });
  });

  test("a record write that fails releases abandoned{hitl, persist} and answers the store's error: no record, no wakeup", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world, "completed", { createFails: true });
    const admitted = admittedPlan("user-delegated-pending", "run-persist-failed");

    expect(await hitl.service.startRun(admitted, null)).toEqual(err(REDIS_DOWN));
    expect(required(await hitl.runStore.get(admitted.runId), "run record read")).toBeNull();
    expect(hitl.woken).toEqual([]);
    expectReleased(world, admitted.runId, { kind: "abandoned", path: "hitl", step: "persist" });
  });

  test("an establishment refusal answers run-authority-refused: no record, no wakeup, released abandoned{hitl, establish}", async () => {
    const world = makeWorld({ exchange: REFUSED });
    const hitl = hitlServiceOver(world);
    const admitted = admittedPlan("user-delegated-pending", "run-refused");

    expect(await hitl.service.startRun(admitted, null)).toEqual(
      err({ kind: "run-authority-refused", refusal: { kind: "delegation-not-established", reason: "refused" } }),
    );
    expect(required(await hitl.runStore.get(admitted.runId), "run record read")).toBeNull();
    expect(hitl.woken).toEqual([]);
    expect(world.releases).toEqual([admitted.runId]);
    expect(world.causes()).toEqual([releaseCauseOf({ kind: "abandoned", path: "hitl", step: "establish" })]);
  });

  const endings: readonly { readonly behavior: SliceBehavior; readonly outcome: HitlRunEnding["outcome"] }[] = [
    { behavior: "completed", outcome: "completed" },
    { behavior: "failed", outcome: "failed" },
    { behavior: "throws", outcome: "processing-abandoned" },
  ];
  for (const { behavior, outcome } of endings) {
    test(`a slice that ${behavior === "throws" ? "throws (IN-9)" : `ends ${behavior}`} ends the run through one endRun{${outcome}}: custody absent`, async () => {
      const world = makeWorld();
      const hitl = hitlServiceOver(world, behavior);
      const bound = await startedDelegated(hitl, `run-${behavior}`);

      expect(await hitl.service.processRun(hitl.leases.acquire(bound.runId, "worker"))).toEqual(ok(undefined));

      expect(hitl.slices()).toBe(1);
      expect(required(await hitl.service.getRun(bound.runId), "run view")?.record.status.kind).toBe(outcome === "completed" ? "completed" : "failed");
      expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome } });
    });
  }

  test("a suspended slice continues the run: custody stays held and nothing is released", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world, "suspended");
    const bound = await startedDelegated(hitl, "run-suspended");

    expect(await hitl.service.processRun(hitl.leases.acquire(bound.runId, "worker"))).toEqual(ok(undefined));

    expect(required(await hitl.service.getRun(bound.runId), "run view")?.record.status.kind).toBe("suspended");
    expect(await isHeld(world, bound)).toBe(true);
    expect(world.releases).toEqual([]);
  });

  test("a corrupt checkpoint settles the run failed and ends it through endRun{corrupt-checkpoint}, executing nothing", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await startedDelegated(hitl, "run-corrupt");
    // A crashed worker tore the checkpoint through the store's own guarded write.
    const tearing = hitl.leases.acquire(bound.runId, "tearing-worker");
    const fence = required(await hitl.runStore.beginExecution(tearing, 60_000), "execution fence");
    required(await hitl.runStore.saveCheckpoint(tearing, fence, { checkpoint: "}{ torn", approvals: [] }), "torn checkpoint");

    expect(await hitl.service.processRun(hitl.leases.acquire(bound.runId, "worker"))).toEqual(ok(undefined));

    expect(hitl.slices()).toBe(0);
    expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome: "corrupt-checkpoint" } });
  });

  test("a wakeup for an evicted record ends the run through endRun{record-evicted}: whatever it held is released", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await startedDelegated(hitl, "run-evicted");
    // The record expired: the wakeup reaches a worker whose store no longer holds it, over the same owner.
    const evicted = hitlServiceOver(world);

    expect(await evicted.service.processRun(evicted.leases.acquire(bound.runId, "worker"))).toEqual(ok(undefined));

    expect(hitl.slices() + evicted.slices()).toBe(0);
    expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome: "record-evicted" } });
  });
});

describe("INV-4 sibling rows: the HITL service keeps a parked run's custody", () => {
  test("a run awaiting re-authorization: a wake and a reconciliation sweep neither execute nor end it, so custody stays held and nothing is released", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await parkedDelegated(hitl, "run-parked");

    expect(await hitl.service.processRun(hitl.leases.acquire(bound.runId, "waking-worker"))).toEqual(ok(undefined));
    expect(await hitl.service.reconcileActiveRuns()).toEqual(ok([]));

    expect(hitl.slices()).toBe(0);
    expect(hitl.woken).toEqual([]);
    const parked = required(await hitl.service.getRun(bound.runId), "run view");
    expect(parked?.record.status).toEqual(PARKED);
    expect(await isHeld(world, bound)).toBe(true);
    expect(world.releases).toEqual([]);
    expect(world.causes()).toEqual([]);
  });

  test("past its run deadline the sweep wakes a parked run and the wake settles it failed through one endRun{failed}: custody released once, nothing executed", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await parkedDelegated(hitl, "run-parked-expired");
    hitl.moveTo(bound.authority.delegation.runDeadlineMs);

    expect(await hitl.service.reconcileActiveRuns()).toEqual(ok([{ kind: "woken", runId: bound.runId }]));
    expect(await hitl.service.processRun(hitl.leases.acquire(bound.runId, "expiry-worker"))).toEqual(ok(undefined));

    expect(hitl.slices()).toBe(0);
    expect(required(await hitl.service.getRun(bound.runId), "run view")?.record.status).toEqual({
      kind: "failed",
      error: { kind: "authority-unavailable", agentClientId: AGENT, scope: SITES_READ.capability, cause: { kind: "reauthorization-required", reason: "custody-expired" } },
    });
    expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome: "failed" } });
  });

  test("one second before its run deadline a parked run is still open: the sweep skips it and custody stays held", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await parkedDelegated(hitl, "run-parked-last-second");
    hitl.moveTo(bound.authority.delegation.runDeadlineMs - 1_000);

    expect(await hitl.service.reconcileActiveRuns()).toEqual(ok([]));
    expect(await hitl.service.processRun(hitl.leases.acquire(bound.runId, "waking-worker"))).toEqual(ok(undefined));

    expect(required(await hitl.service.getRun(bound.runId), "run view")?.record.status).toEqual(PARKED);
    expect(await isHeld(world, bound)).toBe(true);
    expect(world.releases).toEqual([]);
  });

  test("a parked run's custody is released only through the owner's endRun once it fails: the LC-2 write alone releases nothing", async () => {
    const world = makeWorld();
    const hitl = hitlServiceOver(world);
    const bound = await parkedDelegated(hitl, "run-parked-failed");
    const failing = hitl.leases.acquire(bound.runId, "expiry-worker");
    required(await hitl.runStore.setStatus(failing, { kind: "failed", error: { kind: "aborted", reason: "re-authorization window closed" } }), "failed status");
    expect(await isHeld(world, bound)).toBe(true);
    expect(world.releases).toEqual([]);

    expect(await world.lifecycle.endRun(bound.runId, { outcome: "failed" })).toEqual({ kind: "released" });
    expectReleased(world, bound.runId, { kind: "hitl-ended", ending: { outcome: "failed" } });
  });
});

// ── Sibling: the run route's one withEstablishedAuthority call ───────────────

const ROUTE_DAG: RegisteredDag = {
  id: dagIdOf("dag-1"),
  team: PARTY.dag.team,
  route: "/dags/dag-1/run",
  dag: { id: dagIdOf("dag-1"), nodes: [], edges: [] } as unknown as RegisteredDag["dag"],
  inputSchema: z.unknown(),
  config: { timeout: 5_000, maxConcurrency: 4, cacheTtlMs: 60_000, checkpointTtlMs: 60_000 },
  meta: { description: "custody release route", version: "1" },
  loadedAt: T0,
  sha: gitSha("c".repeat(40)),
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: "/tmp/dags/team-a/dag-1/dag.ts",
};

type RouteBody = "completed" | "failed" | "throws";

/**
 * The run route over the world's real owner: admission answers the delegated
 * admission for the minted run id, and the body is the route's own, around an
 * executor answering `body`. The route's onError stands in for the host's.
 */
const routeOver = (world: World, body: RouteBody) => {
  const custodyDuringBody: number[] = [];
  let concurrency: ConcurrencyState = initConcurrency(10, 4);
  const deps: RunDagDeps = {
    admitRunAuthority: async (_identity, _registered, _header, runId) => ok(admittedPlan("user-delegated-pending", runId)),
    runAuthority: world.lifecycle,
    getConcurrency: () => concurrency,
    setConcurrency: (next) => {
      concurrency = next;
    },
    circuit: { get: () => initCircuit(T0), set: () => {} },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    createContext: async (_registered, id, _signal) => ({
      ctx: { runId: id } as unknown as NodeContext,
      meterMintedLlm: UNMETERED,
    }),
    executeDag: (async () => {
      custodyDuringBody.push(world.atRest().size);
      if (body === "throws") throw new Error("executor threw");
      return body === "completed" ? ok("done") : err(frameworkError.nodeCrash(nodeId("n"), "node failed", { retriability: "non-retriable" }));
    }) as RunDagDeps["executeDag"],
    clock: () => T0,
    newRunId: () => runIdOf("run-route"),
    logger: SILENT_LOGGER,
  };
  const app = runRouteApp(deps, readyHostState([ROUTE_DAG], T0));
  app.onError((_e, c) => c.json({ ok: false }, 500));
  const submit = async () => (await requestRun(app, ROUTE_DAG.id, "{}")).status;
  return { submit, custodyDuringBody, concurrency: () => concurrency };
};

describe("INV-4 sibling rows: the run route's one withEstablishedAuthority call", () => {
  const rows: readonly { readonly body: RouteBody; readonly status: number; readonly ending: RunBracketEnding }[] = [
    { body: "completed", status: 200, ending: { kind: "sync-settled", ending: { outcome: "completed" } } },
    { body: "failed", status: 500, ending: { kind: "sync-settled", ending: { outcome: "failed" } } },
    { body: "throws", status: 500, ending: { kind: "sync-rejected" } },
  ];
  for (const { body, status, ending } of rows) {
    test(`a sync run whose executor ${body === "throws" ? "throws" : `answers ${body}`} holds custody during the body and releases it once, as ${ending.kind}`, async () => {
      const world = makeWorld();
      const route = routeOver(world, body);

      expect(await route.submit()).toBe(status);

      expect(route.custodyDuringBody).toEqual([1]);
      expectReleased(world, runIdOf("run-route"), ending);
      expect(route.concurrency().global.current).toBe(0);
    });
  }

  test("a refused establishment answers 403 run-authority-refused and releases abandoned{sync, establish}: the body never runs", async () => {
    const world = makeWorld({ exchange: REFUSED });
    const route = routeOver(world, "completed");

    expect(await route.submit()).toBe(403);

    expect(route.custodyDuringBody).toEqual([]);
    expect(world.releases).toEqual([runIdOf("run-route")]);
    expect(world.causes()).toEqual([releaseCauseOf({ kind: "abandoned", path: "sync", step: "establish" })]);
  });
});

// ── A failing delete ─────────────────────────────────────────────────────────

describe("INV-4 owner rows: a failing delete", () => {
  test("endRun answers release-failed with one error log naming runId and cause, no credential bytes, nothing thrown", async () => {
    const world = makeWorld({ release: true });
    const bound = await recordedDelegated(world);
    const ciphertext = [...world.atRest().values()].join();
    const released = await world.lifecycle.endRun(bound.runId, { outcome: "completed" });

    expect(released).toEqual({ kind: "release-failed", error: CUSTODY_DEL_DOWN });
    expect(world.releases).toEqual([bound.runId]);
    const errors = world.logs.filter(({ level }) => level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toEqual({ runId: bound.runId, cause: { kind: "hitl-ended", outcome: "completed" }, error: "redis-unavailable" });
    const logged = JSON.stringify(world.logs);
    expect(logged).not.toContain(refreshSecretOf(1));
    expect(logged).not.toContain(ciphertext);
  });

  test("the sync bracket still answers its body's value, logging the failed release once", async () => {
    const world = makeWorld({ release: true });
    const admitted = admittedPlan("user-delegated-pending");
    const result = await world.lifecycle.withEstablishedAuthority(admitted, WINDOW, async () => ({ ending: { outcome: "aborted" }, value: "partial" }));

    expect(result).toEqual(ok("partial"));
    const errors = world.logs.filter(({ level }) => level === "error");
    expect(errors.map(({ data }) => data)).toEqual([{ runId: admitted.runId, cause: { kind: "sync-ended", outcome: "aborted" }, error: "redis-unavailable" }]);
  });
});
