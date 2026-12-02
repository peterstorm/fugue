/**
 * INV-7 matrix: custody is re-established only through the lifecycle's
 * `reauthorize` (`adapters/run-authority-lifecycle.ts`), the only holder of
 * `reestablishDelegation`, which writes nothing and alone builds a
 * `Reestablished`.
 *
 * The owner rows (Phase 3) establish a delegated run through the real owner
 * and the real delegation adapters (fake realm and Entra transports, the real
 * custody cipher) over the in-memory custody store, then re-authorize it at
 * generated instants under generated custody maxima, and assert:
 *
 *   - while the run window is open, reauthorize answers a Reestablished under
 *     a fresh custody expiry, custodyExpiryFor(t, max, deadline), never past
 *     the unchanged run deadline, sealed under custodyBindingOf(bound');
 *     custody at rest is byte-for-byte what it was (NOTHING written: the
 *     fenced commit, not the lifecycle, persists it) and nothing is released
 *   - once the window has closed it is window-closed, with custody unchanged
 *   - every Err (a refused exchange, a failed realm mint, a failed custody
 *     read) leaves custody exactly as it was, releases nothing, and is
 *     answered as its refusal
 *   - a run already released stays released: re-establishing writes no
 *     ciphertext that outlives it
 *
 * Every row runs over each custody store: the in-memory test fake and the
 * production Redis store (adapters/delegated-custody-store-redis.ts, INV-7's
 * sibling) over one in-memory HitlRedisPort, both judging expiry by the one
 * controlled clock. The store's sibling row adds a run whose custody Entra
 * refused: reauthorize re-establishes from `revoked` and the revoked marker
 * stays, so no store write but the fenced commit's re-opens custody.
 *
 * The store's own contract is one shared case table run over both stores, and
 * over a live Redis when REDIS_URL is set, so the fake the owner rows trust
 * cannot drift from the production store: the key under the tenant prefix from
 * binding.runId, ciphertext only at rest, put never overwrites, revoke guards
 * on the CustodyVersion bytes read and never creates nor overwrites a record
 * replaced after its read, delete idempotent. Beside it, INV-4's tenant-purge
 * cover: purgeTenantKeyspace reclaims every custody record of the tenant. They
 * live here because adapters/__tests__ may import neither the fake nor the
 * supervisor; the Redis-only rows stay in delegated-custody-store-redis.test.ts.
 *
 * A mutant owner that writes custody inside reauthorize, releases on it, or
 * skips the re-establishment fails here.
 *
 * The LC-2 sibling rows put a delegated run's record in the Redis run store
 * and its custody in the Redis custody store on one in-memory HitlRedisPort,
 * park it awaiting re-authorization through the store's real LC-2 writes, and
 * drive the real service and runs handler: a wake, a reconciliation sweep, a
 * status poll and an approval attempt leave custody byte-for-byte, and the
 * run store marks `reauthorized` only an awaiting run, its status write
 * writing no custody. Only `POST /runs/:runId/delegation` re-establishes:
 * the handler, the service's reauthorizeRun, the lifecycle's reauthorize,
 * markReauthorized and the one fenced commit writing the record and custody
 * together, the run deadline kept (INV-8 beside it). A second presentation
 * after the commit, a record evicted between the read and the commit, and a
 * record a concurrent winner rewrote there each get 409 with zero keys written.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { dagId, err, nodeId, ok, runId, type CapabilityBroker, type RunId } from "@fuguejs/framework";
import { createCustodyCipher } from "../adapters/custody-cipher.js";
import { createRedisDelegatedCustodyStore } from "../adapters/delegated-custody-store-redis.js";
import { establishDelegation, reestablishDelegation } from "../adapters/delegation-establishment.js";
import { createRedisConnectivity, requireHitlRedisPort } from "../adapters/redis-connectivity.js";
import { createRunAuthorityLifecycle } from "../adapters/run-authority-lifecycle.js";
import type { AgentClientId, Team } from "../domain/auth.js";
import type {
  AcquiredCredential,
  AppAcquisitionFault,
  DelegatedGrantFault,
  EntraAgentAuthority,
  EntraIdentityRef,
  ExpiresInSec,
  FederatedAssertion,
  RealmAssertionMint,
} from "../domain/capability-authority-contract.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../domain/capability-catalog.js";
import type { CustodyBinding, DelegatedCustodyStore, HeldFor, HeldRead } from "../domain/delegated-custody-contract.js";
import { custodyBindingOf, custodyExpiryFor, custodyTtlSecOf, parseCustodySeconds, transitionCustody } from "../domain/delegated-custody.js";
import { durationOfSeconds, epochMsOf } from "../domain/duration.js";
import { custodyKeyOf, encodeCustody } from "../domain/port/delegated-custody-store.js";
import { redactSecret } from "../domain/redacted-secret.js";
import { accessOf, delegatedBoundOf, originOf } from "../domain/run-authority.js";
import type {
  AdmittedRun,
  BoundAuthority,
  CustodyKeyring,
  CustodySeconds,
  DelegatingEntraLeg,
  EntraClientId,
  EntraLeg,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  RealmSubject,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import { tenantId, type TenantId } from "../domain/tenant-id.js";
import type { RedisPort } from "../ports.js";
import { purgeTenantKeyspace } from "../supervisor/lifecycle/purge-keyspace.js";
import { createClockControl, createInMemoryRedis } from "./acceptance/support/identity-fakes.js";
import { Hono } from "hono";
import { markTeam } from "../domain/auth.js";
import { createRedisRunStore } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority, type RunLease } from "../hitl/ports.js";
import { createHitlRunService } from "../hitl/service.js";
import { tryRunTimestampMs } from "../hitl/types.js";
import type { HostEnv } from "../http/env.js";
import { createApproveRunHandler, createGetRunHandler, createReauthorizeRunHandler } from "../http/handlers/runs.js";
import { DELEGATED_AUTHORIZATION_HEADER } from "../http/delegated-token-header.js";
import { createDelegatedCustodyStoreFake } from "./fixtures/delegated-custody-store-fake.js";

// ── One delegated run ────────────────────────────────────────────────────────

const ESTABLISHED_AT = 1_950_000_000_000;
const RUN_WINDOW_SEC = 3_600;
const tenant = "reauth-tenant" as TenantId;
const agent = "agent-reauth" as AgentClientId;
const agentEntra = "5e5e5e5e-0000-4000-8000-00000000005e" as EntraClientId;
const entraTenant = "5f5f5f5f-0000-4000-8000-00000000005f" as EntraTenantId;
const person = { realmSub: "realm-sub-reauth" as RealmSubject, entra: { oid: "5d5d5d5d-0000-4000-8000-00000000005d" as EntraObjectId, tid: entraTenant } };

const catalog = (() => {
  const parsed = parseCapabilityCatalog({ "msgraph:tasks.write": { authority: "delegated", resource: "graph" } });
  if (!parsed.ok) throw new Error("catalog");
  return parsed.value;
})();
const TASKS = { nodeId: nodeId("tasks"), capability: "msgraph:tasks.write" };

const delegatingAccess = (() => {
  const classified = classifyCapabilities(catalog, [TASKS]);
  const access = classified.ok ? accessOf(classified.value) : undefined;
  if (access?.kind !== "delegating") throw new Error("delegating access");
  return access;
})();

const presented = (token: string): VerifiedDelegationGrant =>
  ({ token: redactSecret(token), claims: { principal: person.entra, client: agentEntra, expiresAtMs: epochMsOf(ESTABLISHED_AT + 7_200_000) } }) as unknown as VerifiedDelegationGrant;

/** Test-only: an AdmittedRun as admitRunAuthority would build it. */
const delegatedRun = (id: string): AdmittedRun =>
  ({
    runId: runId(id),
    dagId: dagId("reauth-dag"),
    ownerTeam: "reauth-team" as Team,
    plan: { kind: "user-delegated-pending", agentClientId: agent, initiator: person, access: delegatingAccess, grant: presented("first-token") },
  }) as AdmittedRun;

const custodySecondsOf = (seconds: number): CustodySeconds => {
  const parsed = parseCustodySeconds(seconds, 604_800);
  if (!parsed.ok) throw new Error("custody seconds");
  return parsed.value;
};

const legWith = (max: CustodySeconds): DelegatingEntraLeg =>
  ({
    kind: "wired",
    directory: { model: "app-registration", tenant: entraTenant, agents: new Map([[agent, agentEntra]]) },
    delegation: {
      kind: "wired",
      maxSec: max,
      scope: "access_as_user",
      clients: new Set(),
      keys: { active: "kr", keys: new Map([["kr", crypto.getRandomValues(new Uint8Array(32))]]) } as unknown as CustodyKeyring,
    },
  }) as unknown as DelegatingEntraLeg;

// ── Transports the exchange crosses, each scriptable ─────────────────────────

type Faults = { mint?: AppAcquisitionFault; exchange?: DelegatedGrantFault; read?: boolean; defect?: boolean; release?: boolean };

const issued = (token: string): AcquiredCredential => ({ accessToken: redactSecret(token), expiresInSec: 600 as ExpiresInSec }) as AcquiredCredential;

const realmMint = (faults: Faults): RealmAssertionMint => ({
  mintFederationAssertion: async (_who, capability) =>
    faults.mint === undefined ? ok({ capability, token: redactSecret("federated") } as FederatedAssertion) : err(faults.mint),
});

const entraWith = (faults: Faults): EntraAgentAuthority => {
  let issuedRefreshes = 0;
  return {
    establishDelegation: async () => {
      if (faults.exchange !== undefined) return err(faults.exchange);
      issuedRefreshes += 1;
      return ok({ refresh: redactSecret(`reauth-refresh-${issuedRefreshes}`), access: issued("delegated-access") });
    },
    acquireApp: async () => ok(issued("never-app")),
    redeemDelegation: async () => ok(issued("never-redeemed")),
  };
};

/** Test-only: an agent run admitted with no brokered requirement. */
const agentRun = (id: string): AdmittedRun => {
  const classified = classifyCapabilities(catalog, []);
  const access = classified.ok ? accessOf(classified.value) : undefined;
  if (access?.kind !== "app") throw new Error("app access");
  return { runId: runId(id), dagId: dagId("reauth-dag"), ownerTeam: "reauth-team" as Team, plan: { kind: "agent", agentClientId: agent, access } } as AdmittedRun;
};

// ── The custody stores the owner runs over ───────────────────────────────────

/** A custody store and a scan of every live custody record it holds, key → stored bytes. */
type CustodyBackend = {
  readonly name: string;
  readonly open: (now: () => EpochMs) => { readonly store: DelegatedCustodyStore; readonly atRest: () => ReadonlyMap<string, string> };
};

const BACKENDS: readonly CustodyBackend[] = [
  {
    name: "the custody store fake",
    open: (now) => {
      const fake = createDelegatedCustodyStoreFake({ tenant, now });
      return { store: fake, atRest: fake.atRest };
    },
  },
  {
    name: "the Redis custody store over the in-memory HitlRedisPort",
    open: () => {
      const memory = createInMemoryRedis();
      const custodyPrefix = `fugue:${tenant}:authority:custody:`;
      return {
        store: createRedisDelegatedCustodyStore(memory.redis, tenant),
        atRest: () => new Map(memory.entries(custodyPrefix).map(({ key, value }) => [key, value] as const)),
      };
    },
  },
];

/** The one controlled clock: the owner, the store fake and the in-memory Redis's TTLs all read it. */
const clock = createClockControl();
afterEach(() => clock.restore());

// ── The owner over a custody store ───────────────────────────────────────────

const runWorld = (backend: CustodyBackend, maxSec: number) => {
  clock.set(ESTABLISHED_AT);
  const faults: Faults = {};
  const writes: string[] = [];
  const releases: RunId[] = [];
  const handlesOver: BoundAuthority[] = [];
  const diagnostics: [level: "info" | "warn" | "error", data: unknown][] = [];
  const { store, atRest } = backend.open(clock.now);
  const leg = legWith(custodySecondsOf(maxSec));
  const shared = {
    identityOf: () => ok({ model: "app-registration", tenant: entraTenant, identity: agentEntra } as EntraIdentityRef),
    assignedScopes: () => new Set([TASKS.capability]),
    mint: realmMint(faults),
    entra: entraWith(faults),
    cipher: createCustodyCipher(leg.delegation.keys),
    leg,
    now: clock.now,
  };
  const writing: Pick<DelegatedCustodyStore, "put"> = {
    put: async (held, nowMs) => {
      writes.push(held.sealed.binding.runId);
      return store.put(held, nowMs);
    },
  };
  const reading: Pick<DelegatedCustodyStore, "get"> = {
    get: async (binding) => (faults.read === true ? err({ kind: "redis-unavailable", operation: "custody get" }) : store.get(binding)),
  };
  const lifecycle = createRunAuthorityLifecycle({
    establish: (admitted, window) => establishDelegation({ ...shared, custody: writing }, admitted, window),
    reestablish: async (bound, grant) =>
      faults.defect === true ? err({ kind: "custody-defect", fault: "cap-exceeded" }) : reestablishDelegation({ ...shared, custody: reading }, bound, grant),
    brokering: { kind: "brokered", catalog, entra: { kind: "dark" } as unknown as EntraLeg },
    capabilityAuthority: {
      forRun: (bound) => {
        handlesOver.push(bound);
        return { broker: {} as unknown as CapabilityBroker, origin: originOf(bound.authority) };
      },
    },
    custody: {
      delete: async (id) => {
        releases.push(id);
        return faults.release === true ? err({ kind: "redis-unavailable", operation: "custody del" }) : store.delete(id);
      },
    },
    logger: {
      info: (_m, data) => void diagnostics.push(["info", data]),
      warn: (_m, data) => void diagnostics.push(["warn", data]),
      error: (_m, data) => void diagnostics.push(["error", data]),
    },
    now: clock.now,
  });

  /** Establishes the run for its record through the owner: custody held, one write. */
  const recorded = async (id: string): Promise<BoundAuthority<UserDelegatedAuthority>> => {
    let bound: BoundAuthority | undefined;
    const result = await lifecycle.establishForRecord(delegatedRun(id), durationOfSeconds(RUN_WINDOW_SEC), async (b) => {
      bound = b;
      return ok(undefined);
    });
    if (!result.ok || bound === undefined) throw new Error(`establishment failed: ${JSON.stringify(result)}`);
    const delegated = delegatedBoundOf(bound);
    if (!delegated.ok) throw new Error("not delegated");
    return delegated.value;
  };

  return {
    lifecycle,
    store,
    atRest,
    faults,
    writes,
    releases,
    handlesOver,
    diagnostics,
    recorded,
    moveTo: clock.set,
  };
};

for (const backend of BACKENDS) {
  describe(backend.name, () => {
    // ── reauthorize: a fresh expiry, nothing written ─────────────────────────────

    describe("INV-7 owner rows: reauthorize re-establishes under a fresh expiry and writes nothing", () => {
      test("open window: Reestablished at custodyExpiryFor(t, max, deadline) ≤ the kept deadline; closed: window-closed; custody untouched either way", async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 60, max: 7_200 }),
            fc.integer({ min: 0, max: RUN_WINDOW_SEC * 1_000 + 5_000 }),
            async (maxSec, elapsedMs) => {
              const world = runWorld(backend, maxSec);
              const bound = await world.recorded("reauth-generated");
              const deadline = bound.authority.delegation.runDeadlineMs;
              const t = ESTABLISHED_AT + elapsedMs;
              world.moveTo(t);
              const atRest = world.atRest();
              const result = await world.lifecycle.reauthorize(bound, presented("second-token"));

              expect(world.atRest()).toEqual(atRest);
              expect(world.writes).toEqual([bound.runId]);
              expect(world.releases).toEqual([]);
              if (custodyTtlSecOf(deadline, epochMsOf(t)) < 1) {
                expect(result).toEqual(err({ kind: "delegation-not-established", reason: "window-closed" }));
                return;
              }
              if (!result.ok) throw new Error(`expected Ok at +${elapsedMs} ms: ${JSON.stringify(result.error)}`);
              const renewed = result.value.bound;
              expect(renewed.runId).toBe(bound.runId);
              expect(renewed.authority.delegation.runDeadlineMs).toBe(deadline);
              expect(renewed.authority.delegation.custodyExpiresAtMs).toBe(custodyExpiryFor(epochMsOf(t), custodySecondsOf(maxSec), deadline));
              expect(renewed.authority.delegation.custodyExpiresAtMs).toBeLessThanOrEqual(deadline);
              expect(result.value.held.sealed.binding).toEqual(custodyBindingOf(renewed));
            },
          ),
          { numRuns: 40 },
        );
      });

      test("the re-established expiry is fresh: later than the established one when re-authorized later", async () => {
        const world = runWorld(backend, 300);
        const bound = await world.recorded("reauth-fresh");
        world.moveTo(ESTABLISHED_AT + 240_000);
        const result = await world.lifecycle.reauthorize(bound, presented("later-token"));

        if (!result.ok) throw new Error("expected Ok");
        expect(result.value.bound.authority.delegation.custodyExpiresAtMs).toBeGreaterThan(bound.authority.delegation.custodyExpiresAtMs);
      });
    });

    // ── reauthorize: every Err leaves custody as it was ──────────────────────────

    describe("INV-7 owner rows: an Err from the re-establishment leaves custody untouched", () => {
      const failures: readonly { readonly name: string; readonly arrange: (faults: Faults) => void; readonly reason: string }[] = [
        { name: "a refused on-behalf-of exchange", arrange: (f) => void (f.exchange = { kind: "reauthorization-required", reason: "refused" }), reason: "refused" },
        { name: "an unreachable realm mint", arrange: (f) => void (f.mint = { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } }), reason: "unreachable" },
        { name: "a failed custody read", arrange: (f) => void (f.read = true), reason: "unreachable" },
        { name: "a federation rejection", arrange: (f) => void (f.exchange = { kind: "federation-rejected", reason: "subject" }), reason: "federation-rejected" },
      ];

      for (const { name, arrange, reason } of failures) {
        test(`${name}: refused ${reason}, custody byte-for-byte as it was, nothing written or released`, async () => {
          const world = runWorld(backend, 900);
          const bound = await world.recorded(`reauth-${reason}`);
          const atRest = world.atRest();
          world.moveTo(ESTABLISHED_AT + 60_000);
          arrange(world.faults);
          const result = await world.lifecycle.reauthorize(bound, presented("refused-token"));

          expect<unknown>(result).toEqual(err({ kind: "delegation-not-established", reason }));
          expect(world.atRest()).toEqual(atRest);
          expect(world.atRest().size).toBe(1);
          expect(world.writes).toEqual([bound.runId]);
          expect(world.releases).toEqual([]);
          expect(world.diagnostics.filter(([level]) => level !== "info").map(([level, data]) => [level, (data as { runId?: unknown }).runId])).toEqual([
            ["warn", bound.runId],
          ]);
        });
      }

      test("a re-establishment custody defect: refused defect, logged at error, custody untouched", async () => {
        const world = runWorld(backend, 900);
        const bound = await world.recorded("reauth-defect");
        const atRest = world.atRest();
        world.faults.defect = true;
        const result = await world.lifecycle.reauthorize(bound, presented("defect-token"));

        expect(result).toEqual(err({ kind: "delegation-not-established", reason: "defect" }));
        expect(world.atRest()).toEqual(atRest);
        expect(world.diagnostics.filter(([level]) => level === "error")).toEqual([
          ["error", { runId: bound.runId, fault: { kind: "custody-defect", fault: "cap-exceeded" } }],
        ]);
      });

      test("a released run stays released: re-establishing it writes no ciphertext", async () => {
        const world = runWorld(backend, 900);
        const bound = await world.recorded("reauth-after-end");
        expect(await world.lifecycle.endRun(bound.runId, { outcome: "record-evicted" })).toEqual({ kind: "released" });
        world.moveTo(ESTABLISHED_AT + 30_000);
        const result = await world.lifecycle.reauthorize(bound, presented("late-token"));

        expect(result.ok).toBe(true);
        expect(world.atRest().size).toBe(0);
        expect(world.writes).toEqual([bound.runId]);
        expect(world.releases).toEqual([bound.runId]);
      });
    });

    // ── What the re-established authority hands on ───────────────────────────────

    describe("INV-7 owner rows: the re-established authority is what later brackets run under", () => {
      test("the next slice builds its one handle over the re-established bound, never the stale one", async () => {
        const world = runWorld(backend, 600);
        const bound = await world.recorded("reauth-slice");
        world.moveTo(ESTABLISHED_AT + 90_000);
        const reestablished = await world.lifecycle.reauthorize(bound, presented("slice-token"));
        if (!reestablished.ok) throw new Error("expected Ok");
        const slice = await world.lifecycle.withRecordedAuthority(reestablished.value.bound, [TASKS], async (run) => run.kind);

        expect(slice).toEqual(ok("brokered"));
        expect<unknown>(world.handlesOver).toEqual([reestablished.value.bound]);
        expect(world.releases).toEqual([]);
      });

      test("a delegated bracket runs to the established deadline re-authorization keeps, and is released at its end", async () => {
        const world = runWorld(backend, 600);
        const deadlines: EpochMs[] = [];
        const authorities: unknown[] = [];
        const result = await world.lifecycle.withEstablishedAuthority(delegatedRun("reauth-sync"), durationOfSeconds(RUN_WINDOW_SEC), async (run, deadlineMs) => {
          deadlines.push(deadlineMs);
          authorities.push(run.authority);
          return { ending: { outcome: "completed" }, value: run.kind };
        });

        expect(result).toEqual(ok("brokered"));
        const [authority] = authorities as [UserDelegatedAuthority];
        expect(deadlines).toEqual([authority.delegation.runDeadlineMs]);
        expect(world.atRest().size).toBe(0);
        expect(world.releases).toEqual([runId("reauth-sync")]);
        expect(world.diagnostics).toEqual([["info", { runId: runId("reauth-sync"), cause: { kind: "sync-ended", outcome: "completed" } }]]);
      });

      test("a run with no delegation runs to now + window; a rejected body is still released", async () => {
        const world = runWorld(backend, 600);
        world.moveTo(ESTABLISHED_AT + 1_234);
        const deadlines: EpochMs[] = [];
        await expect(
          world.lifecycle.withEstablishedAuthority(agentRun("reauth-agent"), durationOfSeconds(60), async (_run, deadlineMs) => {
            deadlines.push(deadlineMs);
            throw new Error("agent body rejected");
          }),
        ).rejects.toThrow("agent body rejected");

        expect(deadlines).toEqual([epochMsOf(ESTABLISHED_AT + 1_234 + 60_000)]);
        expect(world.releases).toEqual([runId("reauth-agent")]);
      });

      test("a record whose establishment is refused is never re-authorizable: refused, logged at warn, released", async () => {
        const world = runWorld(backend, 600);
        world.faults.exchange = { kind: "reauthorization-required", reason: "refused" };
        const result = await world.lifecycle.establishForRecord(delegatedRun("reauth-unrecorded"), durationOfSeconds(RUN_WINDOW_SEC), async () => ok("never"));

        expect(result).toEqual(err({ kind: "refused", refusal: { kind: "delegation-not-established", reason: "refused" } }));
        expect(world.releases).toEqual([runId("reauth-unrecorded")]);
        expect(world.diagnostics.map(([level]) => level)).toEqual(["info", "warn"]);
      });

      test("a sync bracket whose establishment is refused answers that refusal, runs no body, builds no handle and is released", async () => {
        const world = runWorld(backend, 600);
        world.faults.exchange = { kind: "reauthorization-required", reason: "refused" };
        const bodies: unknown[] = [];
        const result = await world.lifecycle.withEstablishedAuthority(delegatedRun("reauth-sync-refused"), durationOfSeconds(RUN_WINDOW_SEC), async (run) => {
          bodies.push(run);
          return { ending: { outcome: "completed" }, value: "never" };
        });

        expect(result).toEqual(err({ kind: "delegation-not-established", reason: "refused" }));
        expect(bodies).toEqual([]);
        expect(world.handlesOver).toEqual([]);
        expect(world.atRest().size).toBe(0);
        expect(world.releases).toEqual([runId("reauth-sync-refused")]);
        expect(world.diagnostics).toEqual([
          ["info", { runId: runId("reauth-sync-refused"), cause: { kind: "establishment-abandoned", path: "sync", step: "establish" } }],
          ["warn", { runId: runId("reauth-sync-refused"), fault: { kind: "reauthorization-required", reason: "refused" } }],
        ]);
      });

      test("a record that failed to persist leaves nothing to re-authorize: persist-failed, custody released", async () => {
        const world = runWorld(backend, 600);
        const failure = { kind: "redis-unavailable", operation: "record set" } as const;
        const result = await world.lifecycle.establishForRecord(delegatedRun("reauth-unpersisted"), durationOfSeconds(RUN_WINDOW_SEC), async () => err(failure));

        expect(result).toEqual(err({ kind: "persist-failed", error: failure }));
        expect(world.atRest().size).toBe(0);
      });

      test("ending a run whose custody cannot be deleted is release-failed, logged once at error", async () => {
        const world = runWorld(backend, 600);
        const bound = await world.recorded("reauth-undeletable");
        world.faults.release = true;

        expect(await world.lifecycle.endRun(bound.runId, { outcome: "failed" })).toEqual({
          kind: "release-failed",
          error: { kind: "redis-unavailable", operation: "custody del" },
        });
        expect(world.diagnostics).toEqual([
          ["error", { runId: bound.runId, cause: { kind: "hitl-ended", outcome: "failed" }, error: "redis-unavailable" }],
        ]);
      });
    });

    // ── The custody store's sibling row ──────────────────────────────────────

    describe("INV-7 sibling row: the custody store holds what establishment wrote, and reauthorize adds nothing to it", () => {
      test("established custody is one ciphertext record under the run's key in the tenant keyspace", async () => {
        const world = runWorld(backend, 900);
        const bound = await world.recorded("reauth-at-rest");
        const atRest = world.atRest();

        expect([...atRest.keys()]).toEqual([custodyKeyOf(tenant, bound.runId)]);
        expect([...atRest.values()].join("")).not.toContain("reauth-refresh-1");
        const read = await world.store.get(custodyBindingOf(bound));
        expect(read.ok && read.value.kind).toBe("held");
      });

      test("custody Entra refused re-establishes from revoked through reauthorize; the revoked marker stays, nothing written or released", async () => {
        const world = runWorld(backend, 900);
        const bound = await world.recorded("reauth-revoked");
        const read = await world.store.get(custodyBindingOf(bound));
        if (!read.ok || read.value.kind !== "held") throw new Error(`expected held custody, got ${JSON.stringify(read)}`);
        expect(await world.store.revoke(read.value, clock.now())).toEqual(ok("revoked"));
        const revoked = world.atRest();
        world.moveTo(ESTABLISHED_AT + 120_000);
        const result = await world.lifecycle.reauthorize(bound, presented("after-refusal-token"));

        if (!result.ok) throw new Error(`expected Ok: ${JSON.stringify(result.error)}`);
        expect(result.value.held.sealed.binding).toEqual(custodyBindingOf(result.value.bound));
        expect(world.atRest()).toEqual(revoked);
        expect(await world.store.get(custodyBindingOf(result.value.bound))).toEqual(ok({ kind: "revoked", reason: "refused" }));
        expect(world.writes).toEqual([bound.runId]);
        expect(world.releases).toEqual([]);
      });
    });
  });
}

// ── LC-2 sibling rows: the run store, the service and the runs handler ────────

describe("INV-7 sibling rows (LC-2): no status write, wake or runs route re-establishes custody", () => {
  const PARKED = { kind: "awaiting-reauthorization", nodeId: TASKS.nodeId, capability: TASKS.capability, reason: "refused" } as const;
  const REAUTHORIZED = { kind: "reauthorized", nodeId: TASKS.nodeId } as const;

  /**
   * A delegated run recorded through the owner, with its record in the Redis
   * run store and its custody in the Redis custody store, both on one
   * in-memory HitlRedisPort, parked awaiting re-authorization through the
   * store's real LC-2 writes; the real service and runs handler serve it.
   */
  const parkedWorld = async (id: string, options: { readonly beforeCommit?: (memory: ReturnType<typeof createInMemoryRedis>) => Promise<void> } = {}) => {
    const memory = createInMemoryRedis();
    const custodyPrefix = `fugue:${tenant}:authority:custody:`;
    const sharedRedis: CustodyBackend = {
      name: "the Redis custody store sharing the run store's HitlRedisPort",
      open: () => ({
        store: createRedisDelegatedCustodyStore(memory.redis, tenant),
        atRest: () => new Map(memory.entries(custodyPrefix).map(({ key, value }) => [key, value] as const)),
      }),
    };
    const world = runWorld(sharedRedis, 900);
    const bound = await world.recorded(id);

    const leases = createRunLeaseAuthority();
    /** The run store's port: the fenced commit may be raced by the option's other writer, between read and commit. */
    const commits: string[][] = [];
    const storePort = {
      ...memory.redis,
      setAllIfValues: async (...args: Parameters<typeof memory.redis.setAllIfValues>) => {
        commits.push(args[1].map((write) => write.key));
        await options.beforeCommit?.(memory);
        return memory.redis.setAllIfValues(...args);
      },
    };
    const runStore = createRedisRunStore(storePort, tenant, { ttlSec: RUN_WINDOW_SEC, now: clock.now }, leases.verifier);
    const leaseOf = async (owner: string): Promise<RunLease> => {
      const lockKey = `fugue:${tenant}:hitl:lock:${bound.runId}`;
      await memory.redis.del(lockKey);
      const locked = await memory.redis.setNx(lockKey, owner, { expiresInSec: 60 });
      if (!locked.ok || !locked.value) throw new Error("could not take the run lock");
      return leases.issuer.issue(bound.runId, owner, new AbortController().signal);
    };
    const createdAtMs = tryRunTimestampMs(ESTABLISHED_AT);
    if (!createdAtMs.ok) throw new Error("timestamp fixture");
    const created = await runStore.create({
      runId: bound.runId,
      dagId: dagId("reauth-dag"),
      ownerTeam: markTeam("reauth-team"),
      input: null,
      authority: bound.authority,
      status: { kind: "queued" },
      checkpoint: "{}",
      createdAtMs: createdAtMs.value,
      updatedAtMs: createdAtMs.value,
    });
    const parking = await leaseOf("parking-worker");
    const running = await runStore.setStatus(parking, { kind: "running" });
    const parked = await runStore.setStatus(parking, PARKED);
    if (!created.ok || !running.ok || !parked.ok) throw new Error("could not park the run");

    /**
     * Every collaborator but the run store and the lifecycle's reauthorize: a
     * parked run's wake, poll and refused approval reach none of them, and
     * only the re-authorization route reaches reauthorize.
     */
    const untouched = { calls: [] as string[] };
    const refuse = <P extends object>(port: string): P =>
      new Proxy({} as P, { get: (_t, method) => () => { untouched.calls.push(`${port}.${String(method)}`); throw new Error(`${port} reached`); } });
    const reauthorizations: RunId[] = [];
    const enqueued: RunId[] = [];
    const service = createHitlRunService({
      runStore,
      runQueue: {
        enqueue: async (rid) => {
          enqueued.push(rid);
          return ok(undefined);
        },
      },
      decisions: refuse("decisions"),
      notifier: refuse("notifier"),
      executor: refuse("executor"),
      clock: clock.now,
      runAuthority: {
        establishForRecord: refuse<{ go: () => never }>("runAuthority.establishForRecord").go,
        endRun: refuse<{ go: () => never }>("runAuthority.endRun").go,
        reauthorize: async (b, grant) => {
          reauthorizations.push(b.runId);
          return world.lifecycle.reauthorize(b, grant);
        },
      },
      runTtl: durationOfSeconds(RUN_WINDOW_SEC),
      tenant,
      verifyReauthorization: async () => ok(presented("second-token")),
      delegatedAudience: (who) => (who === agent ? { kind: "audience", audience: agentEntra } : { kind: "agent-unmapped", agentClientId: who }),
    });
    const app = new Hono<HostEnv>();
    app.use("*", async (c, next) => {
      c.set("authIdentity", { kind: "user", sub: person.realmSub, azp: "realm-client", entra: person.entra, canRunDag: () => true });
      await next();
    });
    app.get("/runs/:runId", createGetRunHandler({ hitl: service }));
    app.post("/runs/:runId/approve", createApproveRunHandler({ hitl: service }));
    app.post("/runs/:runId/delegation", createReauthorizeRunHandler({ hitl: service }));
    const present = () =>
      app.request(`/runs/${bound.runId}/delegation`, { method: "POST", headers: { [DELEGATED_AUTHORIZATION_HEADER]: "Bearer second-token" } });

    return { world, bound, runStore, service, app, leaseOf, untouched, memory, reauthorizations, enqueued, commits, present };
  };

  const statusOf = async (parked: Awaited<ReturnType<typeof parkedWorld>>) => {
    const record = await parked.service.getRun(parked.bound.runId);
    return record.ok ? record.value?.record.status : undefined;
  };

  test("a parked run's wake, reconciliation sweep, status poll and approval attempt leave its custody byte-for-byte and its status awaiting", async () => {
    const parked = await parkedWorld("lc2-parked");
    const custody = parked.world.atRest();
    expect(custody.size).toBe(1);

    expect(await parked.service.processRun(await parked.leaseOf("waking-worker"))).toEqual(ok(undefined));
    expect(await parked.service.reconcileActiveRuns()).toEqual(ok([]));
    const polled = await parked.app.request(`/runs/${parked.bound.runId}`);
    expect(polled.status).toBe(200);
    const approval = await parked.app.request(`/runs/${parked.bound.runId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(approval.status).toBe(409);

    expect(parked.untouched.calls).toEqual([]);
    expect(parked.reauthorizations).toEqual([]);
    expect(parked.commits).toEqual([]);
    expect(parked.enqueued).toEqual([]);
    expect(parked.world.atRest()).toEqual(custody);
    expect(parked.world.writes).toEqual([parked.bound.runId]);
    expect(parked.world.releases).toEqual([]);
    expect(await statusOf(parked)).toEqual(PARKED);
  });

  test("POST /runs/:runId/delegation alone re-establishes: reauthorize, then one fenced commit writing the record and custody together under the re-established binding", async () => {
    const parked = await parkedWorld("lc2-reauthorized");
    const custodyKey = custodyKeyOf(tenant, parked.bound.runId);
    const established = parked.world.atRest().get(custodyKey);
    clock.set(ESTABLISHED_AT + 600_000);

    const answered = await parked.present();

    expect(answered.status).toBe(202);
    expect(parked.reauthorizations).toEqual([parked.bound.runId]);
    expect(parked.commits).toEqual([[`fugue:${tenant}:hitl:run:${parked.bound.runId}`, custodyKey]]);
    expect(parked.enqueued).toEqual([parked.bound.runId]);
    expect(await statusOf(parked)).toEqual(REAUTHORIZED);
    // Custody replaced by the commit alone: never by the owner's put, never released.
    const reestablished = parked.world.atRest().get(custodyKey);
    expect(reestablished).toBeDefined();
    expect(reestablished).not.toEqual(established);
    expect(parked.world.writes).toEqual([parked.bound.runId]);
    expect(parked.world.releases).toEqual([]);
    // INV-8 beside INV-7: the record's run deadline is the established one; its custody expiry is fresh.
    const record = await parked.service.getRun(parked.bound.runId);
    const authority = record.ok ? record.value?.record.authority : undefined;
    expect(authority?.kind === "user-delegated" && authority.delegation.runDeadlineMs).toBe(parked.bound.authority.delegation.runDeadlineMs);
    expect(authority?.kind === "user-delegated" && authority.delegation.custodyExpiresAtMs).toBe(
      custodyExpiryFor(epochMsOf(ESTABLISHED_AT + 600_000), custodySecondsOf(900), parked.bound.authority.delegation.runDeadlineMs),
    );
  });

  test("a second presentation after the commit finds the run no longer awaiting: 409, no reauthorize, no commit, custody as the first left it", async () => {
    const parked = await parkedWorld("lc2-second");
    expect((await parked.present()).status).toBe(202);
    const afterFirst = parked.world.atRest();

    const second = await parked.present();

    expect(second.status).toBe(409);
    expect(parked.reauthorizations).toHaveLength(1);
    expect(parked.commits).toHaveLength(1);
    expect(parked.world.atRest()).toEqual(afterFirst);
  });

  test("a record evicted between the read and the commit fails the guard: 409, zero keys written, custody as establishment left it", async () => {
    const parked = await parkedWorld("lc2-evicted", {
      beforeCommit: async (memory) => void (await memory.redis.del(`fugue:${tenant}:hitl:run:${runId("lc2-evicted")}`)),
    });
    const custody = parked.world.atRest();

    const answered = await parked.present();

    expect(answered.status).toBe(409);
    expect(parked.reauthorizations).toEqual([parked.bound.runId]);
    expect(parked.commits).toHaveLength(1);
    expect(parked.world.atRest()).toEqual(custody);
    expect(parked.enqueued).toEqual([]);
    expect(await statusOf(parked)).toBeUndefined();
  });

  test("a record changed between the read and the commit (a concurrent winner) fails the guard: 409, nothing this presentation sealed is written", async () => {
    const parked = await parkedWorld("lc2-raced", {
      beforeCommit: async (memory) => {
        const key = `fugue:${tenant}:hitl:run:${runId("lc2-raced")}`;
        const raw = await memory.redis.get(key);
        if (!raw.ok || raw.value === null) throw new Error("record missing");
        // Other bytes of the same record: the winner's write, as far as the guard can tell.
        await memory.redis.set(key, `${raw.value} `, { expiresInSec: RUN_WINDOW_SEC });
      },
    });
    const custody = parked.world.atRest();

    expect((await parked.present()).status).toBe(409);
    expect(parked.world.atRest()).toEqual(custody);
    expect(parked.enqueued).toEqual([]);
  });

  test("the run store marks reauthorized only a run awaiting re-authorization, and its status write alone writes no custody", async () => {
    const parked = await parkedWorld("lc2-marked");
    const custody = parked.world.atRest();
    const lease = await parked.leaseOf("marking-worker");

    expect(await parked.runStore.setStatus(lease, REAUTHORIZED)).toEqual(ok(undefined));
    expect(parked.world.atRest()).toEqual(custody);

    // A second mark finds the run no longer awaiting: refused, nothing written.
    const again = await parked.runStore.setStatus(lease, REAUTHORIZED);
    expect(again.ok).toBe(false);
    expect(await parked.runStore.setStatus(lease, { kind: "running" })).toEqual(ok(undefined));
    const fromRunning = await parked.runStore.setStatus(lease, REAUTHORIZED);
    expect(fromRunning.ok).toBe(false);
    const record = await parked.service.getRun(parked.bound.runId);
    expect(record.ok && record.value?.record.status).toEqual({ kind: "running" });
    expect(parked.world.atRest()).toEqual(custody);
    expect(parked.world.writes).toEqual([parked.bound.runId]);
    expect(parked.world.releases).toEqual([]);
  });

  test("the parked record's authority round-trips through park and mark as the one custody is bound to, and a record without its Entra principal is corrupt", async () => {
    const parked = await parkedWorld("lc2-initiator");
    const custody = parked.world.atRest();
    const authorityOf = async () => {
      const record = await parked.service.getRun(parked.bound.runId);
      return record.ok ? record.value?.record.authority : undefined;
    };
    expect(await authorityOf()).toEqual(parked.bound.authority);

    const lease = await parked.leaseOf("marking-worker");
    expect(await parked.runStore.setStatus(lease, REAUTHORIZED)).toEqual(ok(undefined));
    expect(await authorityOf()).toEqual(parked.bound.authority);

    // Strip the initiator's principal at rest: the read refuses the record
    // rather than yielding a person without one, and custody is untouched.
    const key = `fugue:${tenant}:hitl:run:${parked.bound.runId}`;
    const raw = await parked.memory.redis.get(key);
    if (!raw.ok || raw.value === null) throw new Error("record missing");
    const stored = JSON.parse(raw.value) as { authority: { initiator: Record<string, unknown> } };
    const { entra: _dropped, ...withoutPrincipal } = stored.authority.initiator;
    const stripped = JSON.stringify({ ...stored, authority: { ...stored.authority, initiator: withoutPrincipal } });
    expect((await parked.memory.redis.set(key, stripped)).ok).toBe(true);
    expect((await parked.runStore.getMetadata(parked.bound.runId)).ok).toBe(false);
    expect((await parked.service.getRun(parked.bound.runId)).ok).toBe(false);
    expect(parked.world.atRest()).toEqual(custody);
  });
});

// ── The custody store contract: one case table over every custody store ──────

/** One custody store under test over its backend, with its tenant and clock. */
type ContractWorld = {
  readonly tenant: TenantId;
  readonly store: DelegatedCustodyStore;
  readonly now: () => EpochMs;
  /** Every live custody record of the tenant, key → stored bytes, as a scan of the backend finds it. */
  readonly atRest: () => Promise<ReadonlyMap<string, string>>;
};

const CONTRACT_SECRET = "contract-sentinel-refresh-7e1a3c5b9d0f2e4a6c8b0d2f4e6a8c0b";
const contractCipher = createCustodyCipher(legWith(custodySecondsOf(900)).delegation.keys);
const REVOKED_AT_REST = encodeCustody({ kind: "revoked", reason: "refused" });

/** Test-only: custodyBindingOf's shape for run `id` of the delegated person, expiring at `expiresAtMs`. */
const contractBinding = (id: string, expiresAtMs: number): CustodyBinding =>
  ({ runId: runId(id), agentClientId: agent, entra: person.entra, expiresAtMs: epochMsOf(expiresAtMs) }) as CustodyBinding;

/** Establishment's successor through LC-1's own guard: sealed under `binding` at `nowMs`. */
const sealedHeld = async (binding: CustodyBinding, nowMs: EpochMs): Promise<HeldFor> => {
  const sealed = await contractCipher.seal(binding, redactSecret(CONTRACT_SECRET));
  const held = transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs, cap: custodySecondsOf(604_800) });
  if (!held.ok) throw new Error(`establish refused: ${held.error.kind}`);
  return held.value;
};

const heldReadIn = async (world: ContractWorld, binding: CustodyBinding): Promise<HeldRead> => {
  const read = await world.store.get(binding);
  if (!read.ok || read.value.kind !== "held") throw new Error(`expected held custody, got ${JSON.stringify(read)}`);
  return read.value;
};

/** Establishes `id` in the world, expiring `lifetimeMs` from now; answers its binding and what was written. */
const established = async (world: ContractWorld, id: string, lifetimeMs = 600_000) => {
  const binding = contractBinding(id, world.now() + lifetimeMs);
  const held = await sealedHeld(binding, world.now());
  expect(await world.store.put(held, world.now())).toEqual(ok(undefined));
  return { binding, held };
};

const contractCases: readonly { readonly name: string; readonly run: (world: ContractWorld) => Promise<void> }[] = [
  {
    name: "a run never written reads absent, and nothing is at rest",
    run: async (world) => {
      expect(await world.store.get(contractBinding("never-written", world.now() + 60_000))).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
    },
  },
  {
    name: "put stores ciphertext only, under fugue:<tenant>:authority:custody:<binding.runId>; get answers it held with the bytes read and its binding",
    run: async (world) => {
      const { binding, held } = await established(world, "established");
      const key = custodyKeyOf(world.tenant, binding.runId);
      const atRest = await world.atRest();
      const raw = atRest.get(key) ?? "";

      expect(key).toBe(`fugue:${world.tenant}:authority:custody:established`);
      expect([...atRest.keys()]).toEqual([key]);
      expect(raw).toBe(encodeCustody(held));
      expect(raw).not.toContain(CONTRACT_SECRET);
      expect(await world.store.get(binding)).toEqual(
        ok({ kind: "held", sealed: held.sealed.credential, version: { runId: binding.runId, raw }, binding } as unknown as HeldRead),
      );
    },
  },
  {
    name: "put never overwrites: a second establishment for the run is an Err and the first bytes stay",
    run: async (world) => {
      const { binding } = await established(world, "written-once");
      const first = await world.atRest();
      const second = await world.store.put(await sealedHeld(binding, world.now()), world.now());

      expect(second.ok ? undefined : second.error.kind).toBe("internal-invariant-violated");
      expect(await world.atRest()).toEqual(first);
    },
  },
  {
    name: "put under one second from the binding expiry is an Err, nothing written",
    run: async (world) => {
      const binding = contractBinding("past-expiry", world.now() + 5_000);
      const late = await world.store.put(await sealedHeld(binding, world.now()), epochMsOf(world.now() + 4_500));

      expect(late.ok ? undefined : late.error.kind).toBe("internal-invariant-violated");
      expect((await world.atRest()).size).toBe(0);
    },
  },
  {
    name: "revoke replaces exactly the held bytes read with revoked{refused}: no ciphertext stays, get reads revoked",
    run: async (world) => {
      const { binding } = await established(world, "refused");

      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));
      expect([...(await world.atRest()).values()]).toEqual([REVOKED_AT_REST]);
      expect(await world.store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
    },
  },
  {
    name: "a binding expiry in fractional milliseconds (a JWT NumericDate's) is established and revoked like any other",
    run: async (world) => {
      const { binding } = await established(world, "fractional-expiry", 600_000.5);

      expect(await world.store.revoke(await heldReadIn(world, binding), world.now())).toEqual(ok("revoked"));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
    },
  },
  {
    name: "revoke guards on the version read: the same read revoked twice is not-current the second time",
    run: async (world) => {
      const { binding } = await established(world, "revoked-twice");
      const read = await heldReadIn(world, binding);

      expect(await world.store.revoke(read, world.now())).toEqual(ok("revoked"));
      expect(await world.store.revoke(read, world.now())).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([REVOKED_AT_REST]);
    },
  },
  {
    name: "revoke never creates: a record deleted after its read stays absent",
    run: async (world) => {
      const { binding } = await established(world, "released-before-revoke");
      const read = await heldReadIn(world, binding);
      await world.store.delete(binding.runId);

      expect(await world.store.revoke(read, world.now())).toEqual(ok("not-current"));
      expect((await world.atRest()).size).toBe(0);
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
    },
  },
  {
    name: "revoke never overwrites a record replaced after its read: the replacement's bytes stay",
    run: async (world) => {
      const { binding } = await established(world, "replaced-after-read");
      const stale = await heldReadIn(world, binding);
      await world.store.delete(binding.runId);
      const replacement = await sealedHeld(binding, world.now());
      await world.store.put(replacement, world.now());

      expect(await world.store.revoke(stale, world.now())).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(replacement)]);
    },
  },
  {
    name: "revoke at the binding expiry is not-current: nothing current to revoke, nothing written",
    run: async (world) => {
      const { binding, held } = await established(world, "revoke-at-expiry");

      expect(await world.store.revoke(await heldReadIn(world, binding), binding.expiresAtMs)).toEqual(ok("not-current"));
      expect([...(await world.atRest()).values()]).toEqual([encodeCustody(held)]);
    },
  },
  {
    name: "delete is idempotent: a held record, its repeat and a run never written all answer Ok and leave nothing",
    run: async (world) => {
      const { binding } = await established(world, "deleted");

      expect(await world.store.delete(binding.runId)).toEqual(ok(undefined));
      expect(await world.store.delete(binding.runId)).toEqual(ok(undefined));
      expect(await world.store.delete(runId("never-written"))).toEqual(ok(undefined));
      expect(await world.store.get(binding)).toEqual(ok({ kind: "absent" }));
      expect((await world.atRest()).size).toBe(0);
    },
  },
];

const runContractCases = (open: () => Promise<ContractWorld> | ContractWorld): void => {
  for (const { name, run } of contractCases) {
    test(name, async () => run(await open()));
  }
};

for (const backend of BACKENDS) {
  describe(`the custody store contract: ${backend.name}`, () =>
    runContractCases(() => {
      clock.set(ESTABLISHED_AT);
      const { store, atRest } = backend.open(clock.now);
      return { tenant, store, now: clock.now, atRest: async () => atRest() };
    }));
}

// ── INV-4's tenant-purge cover ───────────────────────────────────────────────

describe("INV-4 tenant-purge cover: purgeTenantKeyspace reclaims the tenant's custody", () => {
  test("held and revoked custody of a deregistered tenant is gone after its purge; another tenant's custody of the same run stays", async () => {
    clock.set(ESTABLISHED_AT);
    const memory = createInMemoryRedis();
    const other = "other-tenant" as TenantId;
    const purgedWorld: ContractWorld = {
      tenant,
      store: createRedisDelegatedCustodyStore(memory.redis, tenant),
      now: clock.now,
      atRest: async () => new Map(memory.entries(`fugue:${tenant}:`).map(({ key, value }) => [key, value] as const)),
    };
    const kept = createRedisDelegatedCustodyStore(memory.redis, other);
    const { binding } = await established(purgedWorld, "purged-held");
    const revoked = await established(purgedWorld, "purged-revoked");
    expect(await purgedWorld.store.revoke(await heldReadIn(purgedWorld, revoked.binding), clock.now())).toEqual(ok("revoked"));
    const keptHeld = await sealedHeld(binding, clock.now());
    expect(await kept.put(keptHeld, clock.now())).toEqual(ok(undefined));

    expect(await purgeTenantKeyspace(memory.redis, tenant)).toEqual(ok(2));
    expect((await purgedWorld.atRest()).size).toBe(0);
    expect(await purgedWorld.store.get(binding)).toEqual(ok({ kind: "absent" }));
    expect(await purgedWorld.store.get(revoked.binding)).toEqual(ok({ kind: "absent" }));
    expect(memory.entries(`fugue:${other}:`)).toEqual([{ key: custodyKeyOf(other, binding.runId), value: encodeCustody(keptHeld) }]);
  });
});

// ── The shared table over a live Redis ───────────────────────────────────────

const liveRedisUrl = process.env.REDIS_URL;

describe.skipIf(liveRedisUrl === undefined)("the custody store contract: the Redis custody store over a live Redis", () => {
  const opened: { readonly redis: RedisPort; readonly tenant: TenantId; readonly disconnect: () => Promise<void> }[] = [];

  /** Every live key under the tenant's custody prefix, by SCAN over the admin connection. */
  const scanCustody = async (redis: RedisPort, liveTenant: TenantId): Promise<ReadonlyMap<string, string>> => {
    const found = new Map<string, string>();
    let cursor = "0";
    do {
      const page = await redis.scan(`fugue:${liveTenant}:authority:custody:*`, cursor);
      if (!page.ok) throw new Error(`scan failed: ${page.error.kind}`);
      for (const key of page.value.keys) {
        const value = await redis.get(key);
        if (value.ok && value.value !== null) found.set(key, value.value);
      }
      cursor = page.value.cursor;
    } while (cursor !== "0");
    return found;
  };

  const liveWorld = async (): Promise<ContractWorld> => {
    if (liveRedisUrl === undefined) throw new Error("REDIS_URL unset");
    const connected = await createRedisConnectivity(liveRedisUrl);
    if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
    const { redis, disconnect } = connected.value;
    const parsed = tenantId(`custody-${crypto.randomUUID()}`);
    if (!parsed.ok) throw new Error("live test tenant");
    opened.push({ redis, tenant: parsed.value, disconnect });
    return {
      tenant: parsed.value,
      store: createRedisDelegatedCustodyStore(requireHitlRedisPort(redis), parsed.value),
      now: () => epochMsOf(Date.now()),
      atRest: () => scanCustody(redis, parsed.value),
    };
  };

  afterAll(async () => {
    for (const { redis, tenant: liveTenant } of opened) await purgeTenantKeyspace(redis, liveTenant);
    for (const { disconnect } of opened) await disconnect();
  });

  runContractCases(liveWorld);
});
