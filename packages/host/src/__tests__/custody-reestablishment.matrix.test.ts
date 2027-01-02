/**
 * INV-7 matrix: custody is re-established only through the lifecycle's
 * `reauthorize` (`adapters/run-authority-lifecycle.ts`), the only holder of
 * `reestablishDelegation`, which writes nothing and alone builds a
 * `Reestablished`.
 *
 * The owner rows establish a delegated run through the real owner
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
 * The owner and its fakes are fixtures/custody-lifecycle-world.ts's, shared
 * with INV-4's custody-release matrix, and the parked run and its routes are
 * fixtures/parked-run.ts's. The store's own contract, which keeps the fake the
 * owner rows trust from drifting from the production store, is
 * custody-store.contract.test.ts's.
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

import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { dagId, err, nodeId, ok, runId, type RunId } from "@fuguejs/framework";
import { markTeam } from "../domain/auth.js";
import { parseCapabilityCatalog } from "../domain/capability-catalog.js";
import type { DelegatedAudienceAnswer } from "../domain/delegated-custody-contract.js";
import { custodyBindingOf, custodyExpiryFor, custodyTtlSecOf } from "../domain/delegated-custody.js";
import { parseCustodySeconds } from "../domain/__tests__/fixtures/custody-seconds.js";
import { addDuration, durationOfMs, durationOfSeconds, epochMsOf } from "../domain/duration.js";
import { custodyKeyOf } from "../domain/port/delegated-custody-store.js";
import type {
  CustodySeconds,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "../domain/run-authority-contract.js";
import type { EpochMs } from "../domain/primitives.js";
import { tenantId } from "../domain/tenant-id.js";
import { createClockControl } from "./acceptance/support/clock-control.js";
import { createInMemoryRedis } from "./acceptance/support/in-memory-redis.js";
import { createRedisRunStore } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority, type RunLease, type RunStorePort } from "../hitl/ports.js";
import { createHitlRunService } from "../hitl/service.js";
import { DELEGATED_AUTHORIZATION_HEADER } from "../http/delegated-token-header.js";
import {
  admittedDelegated,
  custodyLifecycleWorld,
  delegatedGrantOf,
  refreshSecretOf,
  type CustodyFaults,
  type DelegationParty,
} from "./fixtures/custody-lifecycle-world.js";
import { fakeCustodyBackend, inMemoryRedisCustodyBackend, type CustodyBackend } from "./fixtures/custody-store-contract.js";
import { agentOf, appAccessFor, audienceAnswerOf, delegatingLegOf, entraClientOf, entraTenantOf, initiatorOf, required } from "./fixtures/delegation-fixtures.js";
import { userIdentityOf } from "../domain/__tests__/fixtures/user-identity.js";
import { parkRun, runsAppOver, unreachedPort } from "./fixtures/parked-run.js";
import { admittedOf } from "./fixtures/run-authority-fakes.js";

// ── One delegated run ────────────────────────────────────────────────────────

const ESTABLISHED_AT = epochMsOf(1_950_000_000_000);

/** The instant the given ms after establishment, as the controlled clock is set with it. */
const sinceEstablished = (elapsedMs: number): EpochMs => addDuration(ESTABLISHED_AT, durationOfMs(elapsedMs));
const RUN_WINDOW_SEC = 3_600;
const ENTRA_TENANT = "5f5f5f5f-0000-4000-8000-00000000005f";

const catalog = required(parseCapabilityCatalog({ "msgraph:tasks.write": { authority: "delegated", resource: "graph", permissions: ["User.Read"] } }), "catalog");
const TASKS = { nodeId: nodeId("tasks"), capability: "msgraph:tasks.write" };

/** The one delegating party: a person delegating msgraph:tasks.write to the agent. */
const PARTY: DelegationParty = {
  tenant: required(tenantId("reauth-tenant"), "tenant"),
  agent: agentOf("agent-reauth"),
  agentEntra: entraClientOf("5e5e5e5e-0000-4000-8000-00000000005e"),
  entraTenant: entraTenantOf(ENTRA_TENANT),
  initiator: initiatorOf("realm-sub-reauth", "5d5d5d5d-0000-4000-8000-00000000005d", ENTRA_TENANT),
  catalog,
  requirements: [TASKS],
  dag: { id: dagId("reauth-dag"), team: markTeam("reauth-team") },
  admittedAtMs: ESTABLISHED_AT,
  tokenExpiresAtMs: ESTABLISHED_AT + 7_200_000,
};
const { tenant, agent, agentEntra, initiator: person } = PARTY;

/** The owner's answer for the party's agent: its audience, with its delegating leg's tenant and scope. */
const AGENT_AUDIENCE: DelegatedAudienceAnswer = audienceAnswerOf(delegatingLegOf({ agent, agentEntra, entraTenant: PARTY.entraTenant, maxSec: 900 }), agentEntra);

/** A presentation of `token`, as the verifier answers it. */
const presented = (token: string): VerifiedDelegationGrant => delegatedGrantOf(PARTY, token);

/** The person's delegated run `id`, as admission answers it for their first token. */
const delegatedRun = (id: string) => admittedDelegated(PARTY, runId(id), "first-token");

const custodySecondsOf = (seconds: number): CustodySeconds => required(parseCustodySeconds(seconds, 604_800), "custody seconds");

/** An agent run admitted with no brokered requirement. */
const agentRun = (id: string) => admittedOf(PARTY.dag, runId(id), { kind: "agent", agentClientId: agent, access: appAccessFor(catalog, []) });

// ── The custody stores the owner runs over ───────────────────────────────────

const BACKENDS: readonly CustodyBackend[] = [fakeCustodyBackend(tenant), inMemoryRedisCustodyBackend(tenant)];

/** The one controlled clock: the owner, the store fake and the in-memory Redis's TTLs all read it. */
const clock = createClockControl();
afterEach(() => clock.restore());

// ── The owner over a custody store ───────────────────────────────────────────

/** The shared custody world over `backend` on the controlled clock, established at ESTABLISHED_AT. */
const runWorld = (backend: CustodyBackend, maxSec: number) => {
  clock.set(ESTABLISHED_AT);
  const world = custodyLifecycleWorld({ party: PARTY, backend, maxSec, now: clock.now });
  return {
    ...world,
    /** Establishes the run `id` for its record through the owner: custody held, one write. */
    recorded: (id: string) => world.recorded(runId(id), durationOfSeconds(RUN_WINDOW_SEC)),
    moveTo: clock.set,
  };
};

for (const backend of BACKENDS) {
  describe(backend.name, () => {
    // ── reauthorize: a fresh expiry, nothing written ─────────────────────────────

    describe("INV-7 owner rows: reauthorize re-establishes under a fresh expiry and writes nothing", () => {
      test("open window: Reestablished at custodyExpiryFor(t, max, deadline) ≤ the kept deadline; closed: window-closed; custody untouched either way", async () => {
        await fc.assert(
          fc.property(
            fc.integer({ min: 60, max: 7_200 }),
            fc.integer({ min: 0, max: RUN_WINDOW_SEC * 1_000 + 5_000 }),
            async (maxSec, elapsedMs) => {
              const world = runWorld(backend, maxSec);
              const bound = await world.recorded("reauth-generated");
              const deadline = bound.authority.delegation.runDeadlineMs;
              const t = sinceEstablished(elapsedMs);
              world.moveTo(t);
              const atRest = world.atRest();
              const result = await world.lifecycle.reauthorize(bound, presented("second-token"));

              expect(world.atRest()).toEqual(atRest);
              expect(world.writes).toEqual([bound.runId]);
              expect(world.releases).toEqual([]);
              if (custodyTtlSecOf(deadline, t) < 1) {
                expect(result).toEqual(err({ kind: "delegation-not-established", reason: "window-closed" }));
                return;
              }
              if (!result.ok) throw new Error(`expected Ok at +${elapsedMs} ms: ${JSON.stringify(result.error)}`);
              const renewed = result.value.bound;
              expect(renewed.runId).toBe(bound.runId);
              expect(renewed.authority.delegation.runDeadlineMs).toBe(deadline);
              expect(renewed.authority.delegation.custodyExpiresAtMs).toBe(custodyExpiryFor(t, custodySecondsOf(maxSec), deadline));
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
        world.moveTo(sinceEstablished(240_000));
        const result = await world.lifecycle.reauthorize(bound, presented("later-token"));

        if (!result.ok) throw new Error("expected Ok");
        expect(result.value.bound.authority.delegation.custodyExpiresAtMs).toBeGreaterThan(bound.authority.delegation.custodyExpiresAtMs);
      });
    });

    // ── reauthorize: every Err leaves custody as it was ──────────────────────────

    describe("INV-7 owner rows: an Err from the re-establishment leaves custody untouched", () => {
      const failures: readonly { readonly name: string; readonly arrange: (faults: CustodyFaults) => void; readonly reason: string }[] = [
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
          world.moveTo(sinceEstablished(60_000));
          arrange(world.faults);
          const result = await world.lifecycle.reauthorize(bound, presented("refused-token"));

          expect<unknown>(result).toEqual(err({ kind: "delegation-not-established", reason }));
          expect(world.atRest()).toEqual(atRest);
          expect(world.atRest().size).toBe(1);
          expect(world.writes).toEqual([bound.runId]);
          expect(world.releases).toEqual([]);
          expect(world.diagnostics().filter(([level]) => level !== "info").map(([level, data]) => [level, (data as { runId?: unknown }).runId])).toEqual([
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
        expect(world.diagnostics().filter(([level]) => level === "error")).toEqual([
          ["error", { runId: bound.runId, fault: { kind: "custody-defect", fault: "cap-exceeded" } }],
        ]);
      });

      test("a released run stays released: re-establishing it writes no ciphertext", async () => {
        const world = runWorld(backend, 900);
        const bound = await world.recorded("reauth-after-end");
        expect(await world.lifecycle.endRun(bound.runId, { outcome: "record-evicted" })).toEqual({ kind: "released" });
        world.moveTo(sinceEstablished(30_000));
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
        world.moveTo(sinceEstablished(90_000));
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
        expect(world.diagnostics()).toEqual([["info", { runId: runId("reauth-sync"), cause: { kind: "sync-ended", outcome: "completed" } }]]);
      });

      test("a run with no delegation runs to now + window; a rejected body is still released", async () => {
        const world = runWorld(backend, 600);
        world.moveTo(sinceEstablished(1_234));
        const deadlines: EpochMs[] = [];
        await expect(
          world.lifecycle.withEstablishedAuthority(agentRun("reauth-agent"), durationOfSeconds(60), async (_run, deadlineMs) => {
            deadlines.push(deadlineMs);
            throw new Error("agent body rejected");
          }),
        ).rejects.toThrow("agent body rejected");

        expect(deadlines).toEqual([sinceEstablished(1_234 + 60_000)]);
        expect(world.releases).toEqual([runId("reauth-agent")]);
      });

      test("a record whose establishment is refused is never re-authorizable: refused, logged at warn, released", async () => {
        const world = runWorld(backend, 600);
        world.faults.exchange = { kind: "reauthorization-required", reason: "refused" };
        const result = await world.lifecycle.establishForRecord(delegatedRun("reauth-unrecorded"), durationOfSeconds(RUN_WINDOW_SEC), async () => ok("never"));

        expect(result).toEqual(err({ kind: "refused", refusal: { kind: "delegation-not-established", reason: "refused" } }));
        expect(world.releases).toEqual([runId("reauth-unrecorded")]);
        expect(world.diagnostics().map(([level]) => level)).toEqual(["info", "warn"]);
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
        expect(world.diagnostics()).toEqual([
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
        expect(world.diagnostics()).toEqual([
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
        expect([...atRest.values()].join("")).not.toContain(refreshSecretOf(1));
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
        world.moveTo(sinceEstablished(120_000));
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
   * The run store's LC-2 reauthorized write, driven directly: the one
   * deliberate type hole these rows open, since only markReauthorized may
   * write reauthorized.
   */
  const forceReauthorized = (runStore: RunStorePort, lease: RunLease) =>
    // @ts-expect-error -- a worker update cannot name reauthorized (only markReauthorized writes it); these rows drive the store LC-2 directly
    runStore.setStatus(lease, REAUTHORIZED);

  /**
   * A delegated run recorded through the owner, with its record in the Redis
   * run store and its custody in the Redis custody store, both on one
   * in-memory HitlRedisPort, parked awaiting re-authorization through the
   * store's real LC-2 writes; the real service and runs handler serve it.
   */
  const parkedWorld = async (id: string, options: { readonly beforeCommit?: (memory: ReturnType<typeof createInMemoryRedis>) => Promise<void> } = {}) => {
    const memory = createInMemoryRedis();
    const sharedRedis = inMemoryRedisCustodyBackend(tenant, { memory, name: "the Redis custody store sharing the run store's HitlRedisPort" });
    const world = runWorld(sharedRedis, 900);
    const bound = await world.recorded(id);

    const leases = createRunLeaseAuthority();
    /** The run store's port: the fenced commit may be raced by the option's other writer, between read and commit. */
    const commits: string[][] = [];
    const storePort = {
      ...memory.redis,
      setAllIfValues: async (...args: Parameters<typeof memory.redis.setAllIfValues>) => {
        const keys = args[1].map((write) => write.key);
        // Status writes are guarded metadata writes too; this ledger and race hook
        // judge only the re-authorization commit that writes the record with custody.
        if (keys.some((key) => key.includes(":authority:custody:"))) {
          commits.push(keys);
          await options.beforeCommit?.(memory);
        }
        return memory.redis.setAllIfValues(...args);
      },
    };
    const runStore = createRedisRunStore(storePort, tenant, { ttlSec: RUN_WINDOW_SEC, now: clock.now }, leases.verifier);
    const leaseOf = async (owner: string): Promise<RunLease> => {
      const lockKey = `fugue:${tenant}:hitl:lock:${bound.runId}`;
      await memory.redis.del(lockKey);
      const locked = await memory.redis.setNx(lockKey, owner, { expiresInSec: 60 });
      if (!locked.ok || !locked.value) throw new Error("could not take the run lock");
      return leases.issuer.issue(bound.runId, owner, new AbortController().signal, new AbortController().signal);
    };
    await parkRun({
      runStore,
      create: { runId: bound.runId, dagId: PARTY.dag.id, ownerTeam: PARTY.dag.team, authority: bound.authority, atMs: ESTABLISHED_AT },
      lease: () => leaseOf("parking-worker"),
      parked: PARKED,
    });

    /**
     * Every collaborator but the run store and the lifecycle's reauthorize: a
     * parked run's wake, poll and refused approval reach none of them, and
     * only the re-authorization route reaches reauthorize.
     */
    const untouched = { calls: [] as string[] };
    const refuse = <P extends object>(port: string): P => unreachedPort<P>(port, (call) => void untouched.calls.push(call));
    const reauthorizations: RunId[] = [];
    const enqueued: RunId[] = [];
    const service = createHitlRunService({
      runStore,
      runQueue: {
        enqueue: async (rid) => {
          enqueued.push(rid);
          return ok(undefined);
        },
        isHeld: async () => ok(false),
      },
      decisions: refuse("decisions"),
      notifier: refuse("notifier"),
      executor: refuse("executor"),
      clock: clock.now,
      runAuthority: {
        lifecycle: {
          establishForRecord: refuse<{ go: () => never }>("runAuthority.establishForRecord").go,
          endRun: refuse<{ go: () => never }>("runAuthority.endRun").go,
          reauthorize: async (b, grant) => {
            reauthorizations.push(b.runId);
            return world.lifecycle.reauthorize(b, grant);
          },
        },
        verifyReauthorization: async () => ok(presented("second-token")),
        delegatedAudience: (who) => (who === agent ? AGENT_AUDIENCE : { kind: "agent-unmapped", agentClientId: who }),
      },
      audit: { info: () => {}, warn: () => {}, error: () => {} },
      runTtl: durationOfSeconds(RUN_WINDOW_SEC),
      tenant,
    });
    const app = runsAppOver(service, userIdentityOf(person, { azp: "realm-client" }));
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
    clock.set(sinceEstablished(600_000));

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
      custodyExpiryFor(sinceEstablished(600_000), custodySecondsOf(900), parked.bound.authority.delegation.runDeadlineMs),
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

    expect(await forceReauthorized(parked.runStore, lease)).toEqual(ok(undefined));
    expect(parked.world.atRest()).toEqual(custody);

    // A second mark finds the run no longer awaiting: refused, nothing written.
    const again = await forceReauthorized(parked.runStore, lease);
    expect(again.ok).toBe(false);
    expect(await parked.runStore.setStatus(lease, { kind: "running" })).toEqual(ok(undefined));
    const fromRunning = await forceReauthorized(parked.runStore, lease);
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
    expect(await forceReauthorized(parked.runStore, lease)).toEqual(ok(undefined));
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
