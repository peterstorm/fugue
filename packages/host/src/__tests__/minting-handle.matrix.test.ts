/**
 * INV-6 matrix: each execution bracket mints through exactly one handle, built
 * by the lifecycle (`adapters/run-authority-lifecycle.ts`).
 *
 * The owner rows (Phase 3) run the real owner with a counting capability
 * authority over generated runs (delegated, user-app, agent and unbrokered
 * plans) and generated slice counts, and assert:
 *
 *   - a sync bracket calls forRun exactly once iff its authority is brokered,
 *     over that bracket's own bound authority, and the body's AuthorizedRun
 *     holds that very handle; an unbrokered bracket calls it never
 *   - every HITL slice calls forRun once iff brokered, over the recorded bound,
 *     and never after a failed drift check (authority-changed)
 *   - no other operation builds a handle: a failed establishment,
 *     establishForRecord, reauthorize and endRun call forRun zero times
 *   - mintingAuthorityOf mints only through the bracket's handle (its broker
 *     and origin, the run's meter) and is undefined for an unbrokered run;
 *     the handle's origin is originOf(the bracket's authority)
 *
 * A mutant owner that builds a second handle, skips the drift check or builds
 * one for an unbrokered run fails here.
 *
 * The sibling row for `adapters/run-composition.ts` runs the real
 * createDagExecutor inside the owner's sync bracket, handed the bracket's
 * AuthorizedRun itself: every node mints through that one handle's broker, as
 * its origin, and an unbrokered bracket mints nothing.
 *
 * The sibling row for `hitl/adapters/run-executor.ts` runs the real HITL
 * executor over the owner (`runAuthority`), handed each slice's recorded
 * bound: the executor opens one withRecordedAuthority per slice, so each
 * slice's nodes mint through its own handle, and an unbrokered record mints
 * nothing.
 *
 * The sibling row for `http/handlers/run-dag.ts` submits a sync run to the
 * real route over the owner (`runAuthority`) and the real createDagExecutor:
 * the route opens one withEstablishedAuthority, hands createContext the
 * bracket's authority and executeDag its AuthorizedRun, so every node mints
 * through that one handle, and an unbrokered run mints nothing.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import {
  DAG_INPUT,
  createFetchNode,
  dagId,
  defineDag,
  err,
  makeNodeContext,
  nodeId,
  ok,
  runId,
  toJson,
  type Capability,
  type CapabilityBroker,
  type FrameworkError,
  type Invocation,
  type RunId,
} from "@fuguejs/framework";
import { mintingAuthorityOf } from "../adapters/run-authority-lifecycle.js";
import { reestablishDelegation } from "../adapters/delegation-establishment.js";
import { createDagExecutor } from "../adapters/run-composition.js";
import { createRunExecutor } from "../hitl/adapters/run-executor.js";
import type { RunDagDeps } from "../http/handlers/run-dag.js";
import { initCircuit } from "../domain/circuit-breaker.js";
import { initConcurrency } from "../domain/concurrency.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../hitl/adapters/run-store.js";
import { createDeliveredDecisions, makeRunStoreJobLike } from "../hitl/run-store-job.js";
import { tryRunTimestampMs } from "../hitl/types.js";
import type { RunExecutionRequest } from "../hitl/ports.js";
import { fakeRedis } from "./fixtures/host-boot-fakes.js";
import { mappedHostInfra, registeredMapDag } from "./fixtures/mapped-host.js";
import { parseHostConfig } from "../domain/config.js";
import { tenantId } from "../domain/tenant.js";
import { markTeam } from "../domain/auth.js";
import type { EstablishmentFault } from "../domain/capability-authority-contract.js";
import { parseCapabilityCatalog } from "../domain/capability-catalog.js";
import { openDelegationWindow } from "../domain/delegated-custody.js";
import { durationOfSeconds, epochMsOf } from "../domain/duration.js";
import { boundAuthorityOf } from "../domain/bound-authority.js";
import { originOf, unbrokeredAccessOf } from "../domain/run-authority.js";
import type {
  AuthorizedRun,
  BoundAuthority,
  BrokeredRunAuthority,
  BrokeringNow,
  CapabilityCatalog,
  RawCapabilityRequirement,
  RunAuthority,
  RunAuthorityPlan,
  RunMintingAuthority,
} from "../domain/run-authority-contract.js";
import { createDelegatedCustodyStoreFake } from "./fixtures/delegated-custody-store-fake.js";
import { delegatedPlanOf, delegationExchangeOf, partyLegOf, type DelegationParty } from "./fixtures/custody-lifecycle-world.js";
import { accessFor, agentOf, entraClientOf, entraTenantOf, initiatorOf, userDelegatedBound } from "./fixtures/delegation-fixtures.js";
import { admittedOf, lifecycleFake, UNMETERED } from "./fixtures/run-authority-fakes.js";
import { readyHostState, requestRun, runRouteApp } from "./fixtures/run-route.js";

// ── Generated runs ───────────────────────────────────────────────────────────

const parsedCatalog = (accountsMode: "app" | "delegated"): CapabilityCatalog => {
  const catalog = parseCapabilityCatalog({
    "dynamics:accounts.read": { authority: accountsMode, resource: "dynamics" },
    "msgraph:users.read": { authority: "app", resource: "graph" },
  });
  if (!catalog.ok) throw new Error("catalog");
  return catalog.value;
};

const BOOT = parsedCatalog("delegated");
const ACCOUNTS: RawCapabilityRequirement = { nodeId: nodeId("accounts"), capability: "dynamics:accounts.read" };
const USERS: RawCapabilityRequirement = { nodeId: nodeId("users"), capability: "msgraph:users.read" };
const ALL = [ACCOUNTS, USERS];

const T0 = 1_700_000_000_000;
const ENTRA_TENANT = "6d6d6d6d-0000-4000-8000-00000000006d";
const HANDLES_DAG = { id: dagId("handles-dag"), team: markTeam("handles-team") };

/** The party a delegated run here belongs to: a person delegating the accounts read to the agent. */
const PARTY: DelegationParty = {
  tenant: (() => {
    const parsed = tenantId("handles");
    if (!parsed.ok) throw new Error("tenant");
    return parsed.value;
  })(),
  agent: agentOf("agent-handles"),
  agentEntra: entraClientOf("6e6e6e6e-0000-4000-8000-00000000006e"),
  entraTenant: entraTenantOf(ENTRA_TENANT),
  initiator: initiatorOf("realm-sub-handles", "6c6c6c6c-0000-4000-8000-00000000006c", ENTRA_TENANT),
  catalog: BOOT,
  requirements: ALL,
  dag: HANDLES_DAG,
  admittedAtMs: T0,
  tokenExpiresAtMs: T0 + 3_600_000,
};
const { initiator, agent: agentClientId } = PARTY;

/** The custody max of the host's delegating leg. */
const CUSTODY_MAX_SEC = 600;
const LEG = partyLegOf(PARTY, CUSTODY_MAX_SEC);
const CUSTODY_MAX = LEG.delegation.maxSec;

const brokeringOf = (catalog: CapabilityCatalog): BrokeringNow => ({ kind: "brokered", catalog, entra: LEG });

const access = (requirements: readonly RawCapabilityRequirement[]) => accessFor(BOOT, requirements);

type RunKind = "user-delegated" | "user-app" | "agent" | "unbrokered";
const RUN_KINDS: readonly RunKind[] = ["user-delegated", "user-app", "agent", "unbrokered"];
const runKindArb = fc.constantFrom(...RUN_KINDS);

/** The pending plan admission answers for the party's delegated run: pass 1, then pass 2 over a verified presentation. */
const DELEGATED_PLAN = delegatedPlanOf(PARTY);

const planOf = (kind: RunKind): RunAuthorityPlan => {
  const app = access([USERS]);
  if (app.kind !== "app") throw new Error("access kinds");
  if (kind === "user-delegated") return DELEGATED_PLAN;
  if (kind === "user-app") return { kind: "user-app", agentClientId, initiator, access: app };
  if (kind === "agent") return { kind: "agent", agentClientId, access: app };
  return { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf(ALL) };
};

/** A run of `kind` admitted for the handles DAG under `id`. */
const admittedRun = (kind: RunKind, id: string) => admittedOf(HANDLES_DAG, runId(id), planOf(kind));

// ── The owner with a counting capability authority ───────────────────────────

type Handle = { readonly bound: BoundAuthority<BrokeredRunAuthority>; readonly minting: RunMintingAuthority };

/** A handle's broker where a row never mints: each handle is told apart by its own minting object. */
const INERT_BROKER: CapabilityBroker = { mintFor: async () => ok({}) };

/** What the owner did besides building handles: each delete, and each log line by level. */
type Ledger = { readonly deletes: RunId[]; readonly lines: { readonly level: string; readonly data: unknown }[] };

const ownerWith = (
  options: {
    readonly brokering?: BrokeringNow;
    readonly establishRefused?: boolean;
    readonly establishFault?: EstablishmentFault;
    readonly deleteFails?: boolean;
    /** The broker each handle carries; by default an inert one that records only the handle's run id. */
    readonly brokerFor?: (bound: BoundAuthority<BrokeredRunAuthority>) => CapabilityBroker;
  } = {},
) => {
  const handles: Handle[] = [];
  const ledger: Ledger = { deletes: [], lines: [] };
  const line = (level: string) => (_msg: string, data?: Record<string, unknown>) => void ledger.lines.push({ level, data });
  const now = () => epochMsOf(T0);
  // Re-establishment is the real adapter's, over scripted transports and an empty custody store.
  const exchange = delegationExchangeOf({ party: PARTY, leg: LEG, faults: {}, now, dynamicsOrgHost: "handles.crm.dynamics.com" });
  const custody = createDelegatedCustodyStoreFake({ tenant: PARTY.tenant, now });
  const lifecycle = lifecycleFake({
    establish: async (admitted, window) => {
      if (options.establishFault !== undefined) return err(options.establishFault);
      if (options.establishRefused === true) return err({ kind: "reauthorization-required", reason: "refused" });
      const { agentClientId: agent, initiator: who, access: delegating } = admitted.plan;
      const delegation = openDelegationWindow(now(), window, CUSTODY_MAX);
      return ok(userDelegatedBound({ runId: admitted.runId, agent, initiator: who, access: delegating, delegation }));
    },
    reestablish: (bound, grant) => reestablishDelegation({ ...exchange, custody }, bound, grant),
    brokering: options.brokering ?? brokeringOf(BOOT),
    capabilityAuthority: {
      forRun: (bound) => {
        const broker = options.brokerFor?.(bound) ?? INERT_BROKER;
        const minting = { broker, origin: originOf(bound.authority) };
        handles.push({ bound, minting });
        return minting;
      },
    },
    custody: {
      delete: async (id) => {
        ledger.deletes.push(id);
        return options.deleteFails === true ? err({ kind: "redis-unavailable", operation: "handles" }) : ok(undefined);
      },
    },
    logger: { info: line("info"), warn: line("warn"), error: line("error") },
    now,
  });
  return { lifecycle, handles, ledger };
};

const WINDOW = durationOfSeconds(1_800);
const meter = UNMETERED;
const isBrokered = (kind: RunKind): boolean => kind !== "unbrokered";

/** The decided authority a recorded run carries, bound to its record's run id. */
const recordedBound = (kind: Exclude<RunKind, "user-delegated">, id: string): BoundAuthority => {
  const plan = planOf(kind);
  if (plan.kind === "user-delegated-pending") throw new Error("decided plan expected");
  return boundAuthorityOf({ runId: runId(id), authority: plan });
};

/** The body's run must hold exactly the bracket's handle, and mint only through it. */
const expectMintsThrough = (run: AuthorizedRun, handles: readonly Handle[], authority: RunAuthority): void => {
  const [handle] = handles;
  if (handle === undefined) {
    expect(run.kind).toBe("unbrokered");
    expect(mintingAuthorityOf(run, meter)).toBeUndefined();
    return;
  }
  expect(run.kind === "brokered" ? run.minting : undefined).toBe(handle.minting);
  expect(handle.minting.origin).toEqual(originOf(handle.bound.authority));
  expect(handle.bound.authority).toEqual(authority as BrokeredRunAuthority);
  expect(mintingAuthorityOf(run, meter)).toEqual({ ...handle.minting, meterLlm: meter });
};

// ── Sync brackets ────────────────────────────────────────────────────────────

describe("INV-6 owner rows: one handle per brokered sync bracket", () => {
  test("forRun once iff brokered, over the bracket's bound; the body mints only through that handle", async () => {
    await fc.assert(
      fc.asyncProperty(runKindArb, fc.stringMatching(/^[a-z0-9]{1,12}$/), async (kind, suffix) => {
        const { lifecycle, handles, ledger } = ownerWith();
        const id = `sync-${suffix}`;
        const runs: AuthorizedRun[] = [];
        const answered = await lifecycle.withEstablishedAuthority(admittedRun(kind, id), WINDOW, async (run) => {
          runs.push(run);
          return { ending: { outcome: "completed" }, value: run.kind };
        });

        // The handle lives exactly as long as its bracket: built once, and the bracket ends through one release.
        expect(answered).toEqual(ok(isBrokered(kind) ? "brokered" : "unbrokered"));
        expect(ledger.deletes).toEqual([runId(id)]);
        expect(ledger.lines).toEqual([{ level: "info", data: { runId: runId(id), cause: { kind: "sync-ended", outcome: "completed" } } }]);
        expect(handles.length).toBe(isBrokered(kind) ? 1 : 0);
        expect(handles.map(({ bound }) => bound.runId)).toEqual(isBrokered(kind) ? [runId(id)] : []);
        const [run] = runs;
        if (run === undefined) throw new Error("the body did not run");
        expectMintsThrough(run, handles, run.authority);
      }),
      { numRuns: 40 },
    );
  });

  test("a failed establishment builds no handle and runs no body; it is refused, logged at warn and released", async () => {
    const { lifecycle, handles, ledger } = ownerWith({ establishRefused: true });
    const result = await lifecycle.withEstablishedAuthority(admittedRun("user-delegated", "refused"), WINDOW, async () => ({
      ending: { outcome: "completed" },
      value: "never",
    }));

    expect(result).toEqual(err({ kind: "delegation-not-established", reason: "refused" }));
    expect(handles).toEqual([]);
    expect(ledger.deletes).toEqual([runId("refused")]);
    expect(ledger.lines.map(({ level }) => level)).toEqual(["info", "warn"]);
    expect(ledger.lines[1]?.data).toEqual({ runId: runId("refused"), fault: { kind: "reauthorization-required", reason: "refused" } });
  });

  test("an establishment custody-defect builds no handle and is logged at error, never at warn", async () => {
    const fault: EstablishmentFault = { kind: "custody-defect", fault: "cap-exceeded" };
    const { lifecycle, handles, ledger } = ownerWith({ establishFault: fault });
    const result = await lifecycle.withEstablishedAuthority(admittedRun("user-delegated", "defect"), WINDOW, async () => ({
      ending: { outcome: "completed" },
      value: "never",
    }));

    expect(result).toEqual(err({ kind: "delegation-not-established", reason: "defect" }));
    expect(handles).toEqual([]);
    expect(ledger.lines.filter(({ level }) => level !== "info")).toEqual([{ level: "error", data: { runId: runId("defect"), fault } }]);
  });

  test("a rejected body still built exactly one handle, and its bracket is released", async () => {
    const { lifecycle, handles, ledger } = ownerWith();
    await expect(
      lifecycle.withEstablishedAuthority(admittedRun("agent", "rejected"), WINDOW, async () => {
        throw new Error("body rejected");
      }),
    ).rejects.toThrow("body rejected");
    expect(handles).toHaveLength(1);
    expect(ledger.deletes).toEqual([runId("rejected")]);
  });
});

// ── HITL slices ──────────────────────────────────────────────────────────────

describe("INV-6 owner rows: one handle per brokered HITL slice", () => {
  test("n slices build n handles iff brokered, each over the recorded bound; none on an unbrokered record", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("user-app", "agent", "unbrokered" as const), fc.integer({ min: 1, max: 5 }), async (kind, slices) => {
        // An unbrokered record resumes on an unbrokered host: on a brokered one its requirements are newly-brokered drift.
        const { lifecycle, handles } = kind === "unbrokered" ? ownerWith({ brokering: { kind: "unbrokered" } }) : ownerWith();
        const bound = recordedBound(kind, `slices-${kind}`);
        for (let slice = 0; slice < slices; slice += 1) {
          const before = handles.length;
          const result = await lifecycle.withRecordedAuthority(bound, [USERS], async (run) => {
            expectMintsThrough(run, handles.slice(before), bound.authority);
            return slice;
          });
          expect(result).toEqual(ok(slice));
        }

        expect(handles.length).toBe(isBrokered(kind) ? slices : 0);
        expect(new Set(handles.map(({ minting }) => minting)).size).toBe(handles.length);
        for (const handle of handles) expect<unknown>(handle.bound).toEqual(bound);
      }),
      { numRuns: 30 },
    );
  });

  test("a delegated record's slice builds one handle over the recorded user-delegated bound", async () => {
    const { lifecycle, handles } = ownerWith();
    const recorded: BoundAuthority[] = [];
    await lifecycle.establishForRecord(admittedRun("user-delegated", "slice-delegated"), WINDOW, async (bound) => {
      recorded.push(bound);
      return ok(undefined);
    });
    const [bound] = recorded;
    if (bound === undefined) throw new Error("not recorded");

    expect(handles).toEqual([]);
    await lifecycle.withRecordedAuthority(bound, ALL, async (run) => expectMintsThrough(run, handles, bound.authority));
    expect<unknown>(handles.map((handle) => handle.bound)).toEqual([bound]);
  });

  test("a drifted slice is refused before any handle: none on drift, for every brokered kind", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("user-app", "agent" as const), async (kind) => {
        const { lifecycle, handles } = ownerWith({ brokering: { kind: "unbrokered" } });
        const result = await lifecycle.withRecordedAuthority(recordedBound(kind, `drift-${kind}`), [USERS], async () => "never");

        expect(result).toEqual(err({ kind: "authority-changed", changes: [{ capability: USERS.capability, change: "removed" }] }));
        expect(handles).toEqual([]);
      }),
    );
  });

  test("a mode drift in the boot catalog refuses a delegated slice before any handle", async () => {
    const { lifecycle, handles } = ownerWith({ brokering: brokeringOf(parsedCatalog("app")) });
    const recorded: BoundAuthority[] = [];
    await lifecycle.establishForRecord(admittedRun("user-delegated", "drift-delegated"), WINDOW, async (bound) => {
      recorded.push(bound);
      return ok(undefined);
    });
    const [bound] = recorded;
    if (bound === undefined) throw new Error("not recorded");
    const result = await lifecycle.withRecordedAuthority(bound, [ACCOUNTS], async () => "never");

    expect(result.ok).toBe(false);
    expect(handles).toEqual([]);
  });
});

// ── Operations that never build a handle ─────────────────────────────────────

describe("INV-6 owner rows: no handle outside a bracket", () => {
  test("establishForRecord answers its persist, its refusal or its persist failure, and a recorded run's reauthorize answers its re-establishment; neither builds a handle", async () => {
    const recorded = ownerWith();
    expect(await recorded.lifecycle.establishForRecord(admittedRun("agent", "record-ok"), WINDOW, async () => ok("written"))).toEqual(ok("written"));

    const delegated: BoundAuthority[] = [];
    await recorded.lifecycle.establishForRecord(admittedRun("user-delegated", "record-delegated"), WINDOW, async (bound) => {
      delegated.push(bound);
      return ok(undefined);
    });
    const [bound] = delegated;
    if (bound === undefined || bound.authority.kind !== "user-delegated") throw new Error("not recorded");
    const reauthorized = await recorded.lifecycle.reauthorize(boundAuthorityOf({ runId: bound.runId, authority: bound.authority }), DELEGATED_PLAN.grant);
    expect(reauthorized.ok ? reauthorized.value.bound.runId : reauthorized).toBe(bound.runId);

    const refused = ownerWith({ establishRefused: true });
    expect(await refused.lifecycle.establishForRecord(admittedRun("user-delegated", "record-refused"), WINDOW, async () => ok("never"))).toEqual(
      err({ kind: "refused", refusal: { kind: "delegation-not-established", reason: "refused" } }),
    );

    const unwritten = ownerWith();
    const failure = { kind: "redis-unavailable", operation: "record" } as const;
    expect(await unwritten.lifecycle.establishForRecord(admittedRun("user-app", "record-failed"), WINDOW, async () => err(failure))).toEqual(
      err({ kind: "persist-failed", error: failure }),
    );
    expect(unwritten.ledger.deletes).toEqual([runId("record-failed")]);

    expect([...recorded.handles, ...refused.handles, ...unwritten.handles]).toEqual([]);
  });

  test("endRun builds no handle, and a failing delete is release-failed with one error line", async () => {
    const { lifecycle, handles, ledger } = ownerWith({ deleteFails: true });
    const ended = await lifecycle.endRun(runId("ended"), { outcome: "failed" });

    expect(ended).toEqual({ kind: "release-failed", error: { kind: "redis-unavailable", operation: "handles" } });
    expect(ledger.lines).toEqual([
      { level: "error", data: { runId: runId("ended"), cause: { kind: "hitl-ended", outcome: "failed" }, error: "redis-unavailable" } },
    ]);
    expect(handles).toEqual([]);
  });

  test("endRun over a deletable custody answers released, logs its cause at info and builds no handle", async () => {
    const { lifecycle, handles, ledger } = ownerWith();
    const ended = await lifecycle.endRun(runId("ended-cleanly"), { outcome: "completed" });

    expect(ended).toEqual({ kind: "released" });
    expect(ledger.deletes).toEqual([runId("ended-cleanly")]);
    expect(ledger.lines).toEqual([{ level: "info", data: { runId: runId("ended-cleanly"), cause: { kind: "hitl-ended", outcome: "completed" } } }]);
    expect(handles).toEqual([]);
  });
});

// ── Sibling row: run-composition.ts's createDagExecutor ──────────────────────

const HOST_CONFIG = (() => {
  const parsed = parseHostConfig({
    DAGS_REPO_URL: "https://github.com/org/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "test-admin-token-long-enough",
    ANTHROPIC_API_KEY: "sk-ant-test-key",
  });
  if (!parsed.ok) throw new Error("host config");
  return parsed.value;
})();

const ROUTED_TENANT = (() => {
  const parsed = tenantId("handles");
  if (!parsed.ok) throw new Error("tenant");
  return parsed.value;
})();

/** A chain of `length` capability-free nodes: each dispatch under a wired broker is one mint. */
const chainDag = (length: number) => {
  const ids = Array.from({ length }, (_, i) => `step${i}`);
  const nodes = Object.fromEntries(
    ids.map((id) => [id, createFetchNode({ id, inputSchema: z.number(), outputSchema: z.number(), fetch: async (n: number) => ok(n + 1) })]),
  );
  const edges = ids.map((id, i) => ({ from: i === 0 ? DAG_INPUT : (ids[i - 1] ?? DAG_INPUT), to: id }));
  return defineDag({ id: "handles-chain", nodes, edges, outputNodeId: ids[length - 1] ?? "step0" });
};

/** One mint, as the handle's broker saw it. */
type Mint = { readonly handle: RunId; readonly inv: Invocation; readonly requires: readonly Capability[] };

/** The owner whose every handle's broker records each mint it takes. */
const recordingOwner = () => {
  const mints: Mint[] = [];
  const owner = ownerWith({
    brokerFor: (bound) => ({
      mintFor: async (inv, requires) => {
        mints.push({ handle: bound.runId, inv, requires });
        return ok({});
      },
    }),
  });
  return { ...owner, mints };
};

describe("INV-6 sibling row: createDagExecutor mints only through the bracket's handle", () => {
  test("every node of a brokered bracket mints through its one handle, as its origin; an unbrokered bracket mints nothing", async () => {
    await fc.assert(
      fc.asyncProperty(runKindArb, fc.integer({ min: 1, max: 4 }), async (kind, length) => {
        const { lifecycle, handles, mints } = recordingOwner();
        const id = runId(`sibling-${kind}-${length}`);
        const executeDag = createDagExecutor(HOST_CONFIG);

        const answered = await lifecycle.withEstablishedAuthority(admittedRun(kind, id), WINDOW, async (run) => ({
          ending: { outcome: "completed" },
          value: await executeDag<number, number>(chainDag(length), 0, makeNodeContext({ runId: id, dagId: "handles-chain" }), run, meter),
        }));

        expect(answered).toEqual(ok(ok(length)));
        expect(handles.length).toBe(isBrokered(kind) ? 1 : 0);
        expect(mints.length).toBe(isBrokered(kind) ? length : 0);
        for (const mint of mints) {
          expect(mint.handle).toBe(id);
          expect(mint.inv.runId).toBe(id);
          expect(mint.inv.origin).toEqual(handles[0]?.minting.origin);
          expect(mint.requires).toEqual([]);
        }
        expect(new Set(mints.map(({ inv }) => inv.nodeId)).size).toBe(mints.length);
      }),
      { numRuns: 30 },
    );
  });
});

// ── Sibling row: run-dag.ts's sync route ─────────────────────────────────────

/** The real sync route over the owner and the real createDagExecutor, admitting every submission as `kind`. */
const syncRoute = (kind: RunKind, dag: ReturnType<typeof chainDag>, lifecycle: ReturnType<typeof ownerWith>["lifecycle"], id: RunId) => {
  const contexts: RunAuthority[] = [];
  const registered = registeredMapDag(dag, "handles-team");
  let concurrency = initConcurrency(50, 10);
  const deps: RunDagDeps = {
    admitRunAuthority: async () => ok(admittedRun(kind, id)),
    runAuthority: lifecycle,
    getConcurrency: () => concurrency,
    setConcurrency: (next) => {
      concurrency = next;
    },
    circuit: { get: () => initCircuit(T0), set: () => {} },
    circuitConfig: { threshold: 5, windowMs: 60_000 },
    createContext: async (_registered, contextRunId, _signal, authority) => {
      contexts.push(authority);
      return { ctx: makeNodeContext({ runId: contextRunId, dagId: dag.id }), authority, meterMintedLlm: meter };
    },
    executeDag: createDagExecutor(HOST_CONFIG),
    clock: () => T0,
    newRunId: () => id,
  };
  const app = runRouteApp(deps, readyHostState([registered], 1));
  const submit = async () => {
    const res = await requestRun(app, dag.id, "0");
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  return { submit, contexts };
};

describe("INV-6 sibling row: the sync route mints only through its one bracket's handle", () => {
  test("every node of a brokered sync run mints through its one handle, as its origin; an unbrokered run mints nothing", async () => {
    await fc.assert(
      fc.asyncProperty(runKindArb, fc.integer({ min: 1, max: 4 }), async (kind, length) => {
        const { lifecycle, handles, mints } = recordingOwner();
        const id = runId(`route-${kind}-${length}`);
        const route = syncRoute(kind, chainDag(length), lifecycle, id);

        const answered = await route.submit();

        expect(answered.status).toBe(200);
        expect(answered.json.data).toBe(length);
        expect(handles.length).toBe(isBrokered(kind) ? 1 : 0);
        expect(route.contexts).toEqual([handles[0]?.bound.authority ?? planOf(kind)]);
        expect(mints.length).toBe(isBrokered(kind) ? length : 0);
        for (const mint of mints) {
          expect(mint.handle).toBe(id);
          expect(mint.inv.runId).toBe(id);
          expect(mint.inv.origin).toEqual(handles[0]?.minting.origin);
        }
        expect(new Set(mints.map(({ inv }) => inv.nodeId)).size).toBe(mints.length);
      }),
      { numRuns: 30 },
    );
  });
});

// ── Sibling row: run-executor.ts's HITL slice ────────────────────────────────

type RecordedKind = Exclude<RunKind, "user-delegated">;

const SEEDED_AT = (() => {
  const parsed = tryRunTimestampMs(1_700_000_000_000);
  if (!parsed.ok) throw new Error("timestamp");
  return parsed.value;
})();

/** One queued run of `dag` from its initial checkpoint, as the HITL queue hands it to a slice. */
const queuedSlice = async (dag: ReturnType<typeof chainDag>, bound: BoundAuthority): Promise<RunExecutionRequest> => {
  const id = bound.runId;
  const compiled = compileDagToMachine(dag, 0);
  if (!compiled.ok) throw new Error("compile");
  const checkpoint = toJson({ state: compiled.value.initialState, context: persistDagContext(compiled.value.initialContext, dag) });
  const leases = createInMemoryRunLeaseAuthority();
  const store = createInMemoryRunStore(leases);
  await store.create({
    runId: id,
    dagId: dagId(dag.id),
    ownerTeam: HANDLES_DAG.team,
    input: 0,
    authority: bound.authority,
    status: { kind: "queued" },
    checkpoint,
    createdAtMs: SEEDED_AT,
    updatedAtMs: SEEDED_AT,
  });
  const job = makeRunStoreJobLike(store, leases.acquire(id, "matrix-owner"), { checkpoint, approvals: [] }, createDeliveredDecisions());
  if (!job.ok) throw new Error("job");
  return {
    runId: id,
    dagId: dagId(dag.id),
    input: 0,
    authority: bound,
    signal: new AbortController().signal,
    job: job.value,
    onHumanReview: async () => {
      throw new Error("the chain has no human gate");
    },
    onDecisionConsumed: async () => {},
  };
};

/** The real HITL executor over `dag` and the owner: each slice runs inside the owner's withRecordedAuthority. */
const sliceExecutor = (dag: ReturnType<typeof chainDag>, lifecycle: ReturnType<typeof ownerWith>["lifecycle"]) =>
  createRunExecutor({
    sharedInfra: mappedHostInfra(fakeRedis().redis),
    getRegisteredDag: () => registeredMapDag(dag, "handles-team"),
    runAuthority: lifecycle,
    agentClientMap: { [dag.id]: agentClientId },
    tenant: ROUTED_TENANT,
    fanConcurrencyCap: HOST_CONFIG.FAN_CHILD_CONCURRENCY_MAX,
  });

/** One mint, attributed to the index of the handle whose broker took it. */
type SliceMint = { readonly handleIndex: number; readonly inv: Invocation };

describe("INV-6 sibling row: the HITL executor mints each slice only through that slice's handle", () => {
  test("every node of a brokered slice mints through its own handle, as its origin; an unbrokered record mints nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<RecordedKind>("user-app", "agent", "unbrokered"),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 3 }),
        async (kind, slices, length) => {
          const mints: SliceMint[] = [];
          const { lifecycle, handles } = ownerWith({
            // An unbrokered record resumes on an unbrokered host: on a brokered one its requirements are newly-brokered drift.
            ...(kind === "unbrokered" ? { brokering: { kind: "unbrokered" } as const } : {}),
            brokerFor: () => {
              const handleIndex = handles.length;
              return {
                mintFor: async (inv) => {
                  mints.push({ handleIndex, inv });
                  return ok({});
                },
              };
            },
          });
          const id = runId(`slice-sibling-${kind}-${slices}-${length}`);
          const bound = recordedBound(kind, id);
          const dag = chainDag(length);

          for (let slice = 0; slice < slices; slice += 1) {
            const before = mints.length;
            const request = await queuedSlice(dag, bound);
            const settled = await sliceExecutor(dag, lifecycle).run(request);

            expect(settled.ok ? settled.value.kind : settled).toBe("completed");
            const sliceMints = mints.slice(before);
            expect(sliceMints.length).toBe(isBrokered(kind) ? length : 0);
            for (const mint of sliceMints) {
              expect(mint.handleIndex).toBe(slice);
              expect(mint.inv.runId).toBe(id);
              expect(mint.inv.origin).toEqual(handles[slice]?.minting.origin);
            }
            expect(new Set(sliceMints.map(({ inv }) => inv.nodeId)).size).toBe(sliceMints.length);
          }

          expect(handles.length).toBe(isBrokered(kind) ? slices : 0);
        },
      ),
      { numRuns: 20 },
    );
  });

  test("a slice whose mint needs re-authorization parks at that node through its one handle; any other refusal settles failed, never parked", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Exclude<RecordedKind, "unbrokered">>("user-app", "agent"),
        fc.integer({ min: 1, max: 3 }),
        fc.boolean(),
        async (kind, length, parks) => {
          const refusal: FrameworkError = {
            kind: "authority-unavailable",
            scope: "dynamics:accounts.read",
            agentClientId,
            cause: parks ? { kind: "reauthorization-required", reason: "refused" } : { kind: "federation-rejected", reason: "audience" },
          };
          const mints: SliceMint[] = [];
          const { lifecycle, handles } = ownerWith({
            brokerFor: () => {
              const handleIndex = handles.length;
              return {
                mintFor: async (inv) => {
                  mints.push({ handleIndex, inv });
                  return err(refusal);
                },
              };
            },
          });
          const id = runId(`slice-refused-${kind}-${length}-${parks ? "parks" : "fails"}`);
          const dag = chainDag(length);
          const request = await queuedSlice(dag, recordedBound(kind, id));

          const settled = await sliceExecutor(dag, lifecycle).run(request);

          // The HITL executor's parkOn (AD-13): re-authorization-required parks the node; every other refusal fails the slice.
          expect(settled).toEqual(
            ok(
              parks
                ? { kind: "awaiting-reauthorization", nodeId: nodeId("step0"), capability: "dynamics:accounts.read", reason: "refused" }
                : { kind: "failed", error: refusal },
            ),
          );
          expect(handles.length).toBe(1);
          // The refusal is non-retriable: the first node's one mint, through the one handle, ends the slice.
          expect(mints.map(({ handleIndex, inv }) => [handleIndex, inv.nodeId])).toEqual([[0, nodeId("step0")]]);
          expect(mints[0]?.inv.origin).toEqual(handles[0]?.minting.origin);
        },
      ),
      { numRuns: 10 },
    );
  });
});
