/**
 * Tests for delegation-establishment.ts (AD-6, AD-13): establishDelegation and
 * reestablishDelegation over in-memory port fakes, the real custody cipher and
 * the in-memory custody store.
 *
 * establishDelegation:
 *   - every failure is a typed EstablishmentFault with zero custody writes and
 *     zero app fallback (acquireApp is never called): an unresolvable Entra
 *     identity and an unassigned scope with zero egress, a realm mint fault
 *     with zero Entra egress, an on-behalf-of refusal, a failed put
 *   - the first on-behalf-of exchange is for the first delegated capability
 *     the gate passes, at its audience, for the initiator's verified grant
 *   - the authority carries no run id (BoundAuthority pairs it); the custody
 *     record carries no binding and opens only under custodyBindingOf(bound)
 *   - ONE clock read, after the exchange: runDeadlineMs = addDuration(t, window)
 *     at that read, so a 2 s exchange never shortens the window (IN-3)
 *   - the LC-1 guard precedes every put: a window under 1 s is window-closed
 *     (IN-19), zero put; cap-exceeded and undeclared are unreachable through it
 *   - the user token and the refresh credential appear on no returned value
 *
 * reestablishDelegation:
 *   - a fresh on-behalf-of for the new grant; the LC-1 reestablish guard runs
 *     before the Reestablished is built; zero store writes
 *   - the re-established expiry is custodyExpiryFor(t, max, runDeadlineMs),
 *     runDeadlineMs unchanged; the held is sealed under custodyBindingOf(bound')
 *   - a failed exchange or a failed read leaves the record untouched
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { dagId as dagIdOf, err, ok, runId as runIdOf, type Result, type RunId } from "@fuguejs/framework";
import { establishDelegation, reestablishDelegation } from "../delegation-establishment.js";
import { createCustodyCipher } from "../custody-cipher.js";
import type { AgentClientId, Team } from "../../domain/auth.js";
import type {
  AcquiredCredential,
  AppAcquisitionFault,
  DelegatedGrantFault,
  EntraAgentAuthority,
  EntraIdentityRef,
  EstablishmentFault,
  ExpiresInSec,
  FederatedAssertion,
  RealmAssertionMint,
  ResourceAudience,
} from "../../domain/capability-authority-contract.js";
import type {
  CustodyBinding,
  CustodyCipher,
  DelegatedCustodyStore,
  EstablishDelegationDeps,
  ReestablishDelegationDeps,
  SealedFor,
} from "../../domain/delegated-custody-contract.js";
import {
  custodyBindingOf,
  custodyExpiryFor,
  custodyTtlSecOf,
  openDelegationWindow,
  parseCustodySeconds,
} from "../../domain/delegated-custody.js";
import { addDuration, durationOfMs, epochMsOf } from "../../domain/duration.js";
import { custodyKeyOf, establishmentOf, readCustody, revocationOf } from "../../domain/port/delegated-custody-store.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type {
  AdmittedCapability,
  AdmittedRun,
  BoundAuthority,
  CustodyKeyring,
  CustodySeconds,
  DelegatingAccess,
  DelegatingEntraLeg,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  PendingPlan,
  RealmSubject,
  RedactedSecret,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
  VerifiedEntraClaims,
} from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const T0 = 1_900_000_000_000;
const RUN_TTL_SEC = 604_800;
const TENANT = "acme" as TenantId;
const AGENT = "agent-a" as AgentClientId;
const AGENT_ENTRA = "11111111-1111-4111-8111-111111111111" as EntraClientId;
const ENTRA_TENANT = "00000000-0000-4000-8000-0000000000aa" as EntraTenantId;
const USER = { oid: "00000000-0000-4000-8000-000000000001" as EntraObjectId, tid: ENTRA_TENANT };
const GRAPH_AUDIENCE = "https://graph.microsoft.com";
const DYNAMICS_HOST = "org.crm4.dynamics.com";

const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};
const capOf = (seconds: number): CustodySeconds => unwrap(parseCustodySeconds(seconds, RUN_TTL_SEC));

/** Test-only: an AdmittedCapability as admittedCapabilityOf would mint it. */
const capabilityOf = (name: string, resource: "graph" | "dynamics" = "graph"): AdmittedCapability =>
  ({ name, resource }) as AdmittedCapability;

const SITES_READ = capabilityOf("msgraph:sites.read");
const MAIL_SEND = capabilityOf("msgraph:mail.send");
const DYNAMICS_READ = capabilityOf("dynamics:accounts.read", "dynamics");

/** Test-only: a delegating access as accessOf would build it, delegated entries in admission order. */
const accessOf = (delegated: readonly AdmittedCapability[]): DelegatingAccess =>
  ({
    kind: "delegating",
    delegated: new Map(delegated.map((capability) => [capability.name, { mode: "delegated", capability }])),
    app: new Map(),
    passThrough: new Set<string>(),
  }) as unknown as DelegatingAccess;

/** Test-only: a verified grant as admitDelegatedPresentation would build it. */
const grantOf = (token: string): VerifiedDelegationGrant =>
  ({
    token: redactSecret(token),
    claims: { principal: USER, client: "22222222-2222-4222-8222-222222222222", expiresAtMs: epochMsOf(T0 + 3_600_000) } as unknown as VerifiedEntraClaims,
  }) as VerifiedDelegationGrant;

const INITIATOR = { realmSub: "realm-user-1" as RealmSubject, entra: USER };

const admittedOf = (opts: { readonly runId?: string; readonly delegated?: readonly AdmittedCapability[]; readonly token?: string } = {}) =>
  ({
    runId: runIdOf(opts.runId ?? "run-1"),
    dagId: dagIdOf("dag-1"),
    ownerTeam: "team-a" as Team,
    plan: {
      kind: "user-delegated-pending",
      agentClientId: AGENT,
      initiator: INITIATOR,
      access: accessOf(opts.delegated ?? [SITES_READ]),
      grant: grantOf(opts.token ?? "user-token-1"),
    },
  }) as AdmittedRun<PendingPlan>;

const keyringOf = (): CustodyKeyring =>
  ({ active: "k1", keys: new Map([["k1", crypto.getRandomValues(new Uint8Array(32))]]) }) as unknown as CustodyKeyring;

const legOf = (maxSec: number): DelegatingEntraLeg =>
  ({
    kind: "wired",
    directory: { model: "app-registration", tenant: ENTRA_TENANT, agents: new Map([[AGENT, AGENT_ENTRA]]) },
    delegation: { kind: "wired", keys: keyringOf(), maxSec: capOf(maxSec), clients: new Set(), scope: "access_as_user" },
  }) as unknown as DelegatingEntraLeg;

const IDENTITY = { model: "app-registration", tenant: ENTRA_TENANT, identity: AGENT_ENTRA } as EntraIdentityRef;

const credentialOf = (token: string): AcquiredCredential =>
  ({ accessToken: redactSecret(token), expiresInSec: 3600 as ExpiresInSec }) as AcquiredCredential;

// ── The world: fakes that record every call ──────────────────────────────────

/**
 * The custody store's semantics over a Map, from the port's shared half (key,
 * bytes, TTL, read), as the Redis store applies them: SET NX on put,
 * set-if-value on revoke, key expiry judged by the world's clock.
 */
const custodyStoreOver = (now: () => number) => {
  const entries = new Map<string, { readonly value: string; readonly expiresAtMs: number }>();
  const live = (key: string): string | undefined => {
    const entry = entries.get(key);
    return entry !== undefined && now() < entry.expiresAtMs ? entry.value : undefined;
  };
  const store: DelegatedCustodyStore = {
    put: async (held, at) => {
      const write = establishmentOf(TENANT, held, at);
      if (!write.ok) return write;
      if (live(write.value.key) !== undefined) return err({ kind: "internal-invariant-violated", message: "custody exists", context: {} });
      entries.set(write.value.key, { value: write.value.value, expiresAtMs: now() + write.value.expiresInSec * 1000 });
      return ok(undefined);
    },
    revoke: async (read, at) => {
      const write = revocationOf(TENANT, read, at);
      if (!write.ok || live(write.value.key) !== write.value.expected) return ok("not-current");
      entries.set(write.value.key, { value: write.value.value, expiresAtMs: now() + write.value.expiresInMs });
      return ok("revoked");
    },
    get: async (binding) => readCustody(binding, live(custodyKeyOf(TENANT, binding.runId))),
    delete: async (runId) => {
      entries.delete(custodyKeyOf(TENANT, runId));
      return ok(undefined);
    },
  };
  return {
    ...store,
    recordOf: (runId: RunId) => live(custodyKeyOf(TENANT, runId)),
    liveCount: () => [...entries.keys()].filter((key) => live(key) !== undefined).length,
  };
};

type ExchangeCall = { readonly identity: EntraIdentityRef; readonly capability: string; readonly user: string; readonly resource: ResourceAudience };

type WorldOptions = {
  readonly maxSec?: number;
  readonly exchangeMs?: number;
  readonly assigned?: readonly string[];
  readonly dynamicsOrgHost?: string;
  readonly identityFault?: Extract<AppAcquisitionFault, { readonly kind: "unconfigured"; readonly why: "absent" }>;
  readonly mintFault?: AppAcquisitionFault;
  readonly exchangeFault?: DelegatedGrantFault;
  readonly putFails?: boolean;
  readonly getFails?: boolean;
};

const makeWorld = (opts: WorldOptions = {}) => {
  let nowMs = T0;
  let clockReads = 0;
  let refreshIssued = 0;
  const mints: { agent: AgentClientId; capability: string }[] = [];
  const exchanges: ExchangeCall[] = [];
  const appAcquisitions: unknown[] = [];
  const redeems: unknown[] = [];
  const puts: { binding: CustodyBinding; nowMs: EpochMs }[] = [];
  const gets: CustodyBinding[] = [];
  const refreshes: string[] = [];

  const leg = legOf(opts.maxSec ?? RUN_TTL_SEC);
  const cipher: CustodyCipher = createCustodyCipher(leg.delegation.keys);
  const store = custodyStoreOver(() => nowMs);

  const mint: RealmAssertionMint = {
    mintFederationAssertion: async (agent, capability) => {
      mints.push({ agent, capability: capability.name });
      return opts.mintFault !== undefined
        ? err(opts.mintFault)
        : ok({ token: redactSecret(`assertion-${capability.name}`), capability } as FederatedAssertion);
    },
  };

  const entra: EntraAgentAuthority = {
    acquireApp: async (...args) => {
      appAcquisitions.push(args);
      return ok(credentialOf("app-token"));
    },
    establishDelegation: async (identity, assertion, user, resource) => {
      exchanges.push({ identity, capability: assertion.capability.name, user: revealSecret(user.token), resource });
      nowMs += opts.exchangeMs ?? 0;
      if (opts.exchangeFault !== undefined) return err(opts.exchangeFault);
      refreshIssued += 1;
      const refresh = `refresh-${refreshIssued}`;
      refreshes.push(refresh);
      return ok({ access: credentialOf(`obo-access-${refreshIssued}`), refresh: redactSecret(refresh) });
    },
    redeemDelegation: async (...args) => {
      redeems.push(args);
      return ok(credentialOf("redeemed"));
    },
  };

  const custodyPut: Pick<DelegatedCustodyStore, "put"> = {
    put: async (held, at) => {
      puts.push({ binding: held.sealed.binding, nowMs: at });
      return opts.putFails === true ? err({ kind: "redis-unavailable", operation: "custody put" }) : store.put(held, at);
    },
  };
  const custodyGet: Pick<DelegatedCustodyStore, "get"> = {
    get: async (binding) => {
      gets.push(binding);
      return opts.getFails === true ? err({ kind: "redis-unavailable", operation: "custody get" }) : store.get(binding);
    },
  };

  const now = (): EpochMs => {
    clockReads += 1;
    return epochMsOf(nowMs);
  };

  const shared = {
    identityOf: (agent: AgentClientId) => {
      expect(agent).toBe(AGENT);
      return opts.identityFault !== undefined ? err(opts.identityFault) : ok(IDENTITY);
    },
    assignedScopes: (agent: AgentClientId) => {
      expect(agent).toBe(AGENT);
      return new Set(opts.assigned ?? [SITES_READ.name, MAIL_SEND.name, DYNAMICS_READ.name]);
    },
    ...(opts.dynamicsOrgHost !== undefined ? { dynamicsOrgHost: opts.dynamicsOrgHost } : {}),
    mint,
    entra,
    cipher,
    leg,
    now,
  };
  const establishDeps: EstablishDelegationDeps = { ...shared, custody: custodyPut };
  const reestablishDeps: ReestablishDelegationDeps = { ...shared, custody: custodyGet };

  return {
    establishDeps,
    reestablishDeps,
    store,
    cipher,
    leg,
    mints,
    exchanges,
    appAcquisitions,
    redeems,
    puts,
    gets,
    refreshes,
    clockReads: () => clockReads,
    resetClockReads: () => {
      clockReads = 0;
    },
    setNow: (ms: number) => {
      nowMs = ms;
    },
    nowMs: () => nowMs,
    custodyValue: (runId: RunId) => store.recordOf(runId),
  };
};

type World = ReturnType<typeof makeWorld>;

const WINDOW_MS = 600_000;

const establish = async (world: World, admitted = admittedOf(), windowMs = WINDOW_MS) =>
  establishDelegation(world.establishDeps, admitted, durationOfMs(windowMs));

const establishedIn = async (world: World, admitted = admittedOf(), windowMs = WINDOW_MS): Promise<BoundAuthority<UserDelegatedAuthority>> =>
  unwrap(await establish(world, admitted, windowMs));

/** Opens a stored custody record under `binding` with the world's cipher. */
const openUnder = async (world: World, binding: CustodyBinding, raw: string | undefined): Promise<Result<RedactedSecret, "unopenable" | "not-held">> => {
  const read = unwrap(readCustody(binding, raw));
  if (read.kind !== "held") return err("not-held");
  return world.cipher.open(binding, read.sealed);
};

/** Every failure establishment can return: what it never did and what it never wrote. */
const expectNothingWritten = (world: World, admitted = admittedOf()) => {
  expect(world.puts).toHaveLength(0);
  expect(world.custodyValue(admitted.runId)).toBeUndefined();
  expect(world.appAcquisitions).toHaveLength(0);
  expect(world.redeems).toHaveLength(0);
};

// ── establishDelegation: failures ────────────────────────────────────────────

describe("establishDelegation: every failure is a typed EstablishmentFault, nothing written, no app fallback", () => {
  test("an agent with no Entra identity: the resolver's unconfigured{absent}, zero egress", async () => {
    const fault = { kind: "unconfigured", why: "absent", keys: ["ENTRA_AGENT_IDENTITIES"] } as const;
    const world = makeWorld({ identityFault: fault });
    expect(await establish(world)).toEqual(err(fault));
    expect(world.mints).toHaveLength(0);
    expect(world.exchanges).toHaveLength(0);
    expectNothingWritten(world);
  });

  test("no delegated capability assigned to the agent: grant-missing naming each, zero egress", async () => {
    const world = makeWorld({ assigned: [] });
    const admitted = admittedOf({ delegated: [SITES_READ, MAIL_SEND] });
    expect(await establish(world, admitted)).toEqual(
      err({
        kind: "grant-missing",
        grants: [
          { kind: "capability", capability: SITES_READ },
          { kind: "capability", capability: MAIL_SEND },
        ],
      }),
    );
    expect(world.mints).toHaveLength(0);
    expect(world.exchanges).toHaveLength(0);
    expectNothingWritten(world, admitted);
  });

  test("a delegated Dynamics capability with no org host configured has no audience: grant-missing, zero egress", async () => {
    const world = makeWorld();
    const admitted = admittedOf({ delegated: [DYNAMICS_READ] });
    expect(await establish(world, admitted)).toEqual(err({ kind: "grant-missing", grants: [{ kind: "capability", capability: DYNAMICS_READ }] }));
    expect(world.mints).toHaveLength(0);
    expectNothingWritten(world, admitted);
  });

  test("a realm mint fault is returned as is, with zero Entra egress", async () => {
    const fault: AppAcquisitionFault = { kind: "unreachable", hop: "realm", cause: { kind: "network" } };
    const world = makeWorld({ mintFault: fault });
    expect(await establish(world)).toEqual(err(fault));
    expect(world.mints).toHaveLength(1);
    expect(world.exchanges).toHaveLength(0);
    expectNothingWritten(world);
  });

  test("Entra refusing the on-behalf-of exchange: reauthorization-required{refused}, never app authority", async () => {
    const fault: DelegatedGrantFault = { kind: "reauthorization-required", reason: "refused" };
    const world = makeWorld({ exchangeFault: fault });
    expect(await establish(world)).toEqual(err(fault));
    expect(world.exchanges).toHaveLength(1);
    expectNothingWritten(world);
  });

  test("an on-behalf-of answer without a refresh credential (D8 a) is returned as is", async () => {
    const fault: DelegatedGrantFault = { kind: "unconfigured", why: "rejected", keys: ["offline_access"] };
    const world = makeWorld({ exchangeFault: fault });
    expect(await establish(world)).toEqual(err(fault));
    expectNothingWritten(world);
  });

  test("a failed put: unreachable{custody-store}, the one put attempted and no compensation", async () => {
    const world = makeWorld({ putFails: true });
    expect(await establish(world)).toEqual(err({ kind: "unreachable", hop: "custody-store", cause: { kind: "network" } }));
    expect(world.puts).toHaveLength(1);
    expect(world.custodyValue(admittedOf().runId)).toBeUndefined();
    expect(world.appAcquisitions).toHaveLength(0);
  });

  test("custody already established for the run (NX): the put's Err, the first record kept", async () => {
    const world = makeWorld();
    const admitted = admittedOf();
    await establishedIn(world, admitted);
    const first = world.custodyValue(admitted.runId);
    expect(await establish(world, admitted)).toEqual(err({ kind: "unreachable", hop: "custody-store", cause: { kind: "network" } }));
    expect(world.custodyValue(admitted.runId)).toBe(first);
  });
});

// ── establishDelegation: the exchange ────────────────────────────────────────

describe("establishDelegation: one on-behalf-of exchange for the initiator, by the agent's identity", () => {
  test("mint then on-behalf-of for the first delegated capability, at its audience, with the initiator's grant", async () => {
    const world = makeWorld();
    const admitted = admittedOf({ delegated: [SITES_READ, MAIL_SEND], token: "user-token-xyz" });
    await establishedIn(world, admitted);
    expect(world.mints).toEqual([{ agent: AGENT, capability: SITES_READ.name }]);
    expect(world.exchanges).toEqual([{ identity: IDENTITY, capability: SITES_READ.name, user: "user-token-xyz", resource: GRAPH_AUDIENCE as ResourceAudience }]);
    expect(world.appAcquisitions).toHaveLength(0);
  });

  test("the exchange is for the first delegated capability the gate passes", async () => {
    const world = makeWorld({ assigned: [MAIL_SEND.name] });
    await establishedIn(world, admittedOf({ delegated: [SITES_READ, MAIL_SEND] }));
    expect(world.mints).toEqual([{ agent: AGENT, capability: MAIL_SEND.name }]);
    expect(world.exchanges.map((e) => e.capability)).toEqual([MAIL_SEND.name]);
  });

  test("a Dynamics capability with the org host configured exchanges at the Dataverse audience", async () => {
    const world = makeWorld({ dynamicsOrgHost: DYNAMICS_HOST });
    await establishedIn(world, admittedOf({ delegated: [DYNAMICS_READ] }));
    expect(world.exchanges.map((e) => e.resource)).toEqual([`https://${DYNAMICS_HOST}` as ResourceAudience]);
  });
});

// ── establishDelegation: the authority and its custody ───────────────────────

describe("establishDelegation: the bound authority and its custody record", () => {
  test("the bound pairs the admitted run id with a user-delegated authority that carries no run id", async () => {
    const world = makeWorld();
    const admitted = admittedOf({ runId: "run-42" });
    const bound = await establishedIn(world, admitted);
    expect(bound.runId).toBe(admitted.runId);
    expect(bound.authority).toEqual({
      kind: "user-delegated",
      agentClientId: AGENT,
      initiator: INITIATOR,
      access: admitted.plan.access,
      delegation: openDelegationWindow(epochMsOf(T0), durationOfMs(WINDOW_MS), world.leg.delegation.maxSec),
    });
    expect(Object.keys(bound.authority)).not.toContain("runId");
    expect(Object.keys(bound).sort()).toEqual(["authority", "runId"]);
  });

  test("the record is ciphertext only, carries no binding, and opens only under custodyBindingOf(bound)", async () => {
    const world = makeWorld();
    const admitted = admittedOf();
    const bound = await establishedIn(world, admitted);
    const raw = world.custodyValue(admitted.runId);
    expect(raw).toBeDefined();
    const parsed: unknown = JSON.parse(raw ?? "");
    expect(Object.keys(parsed as object).sort()).toEqual(["kind", "sealed"]);
    for (const leak of [admitted.runId, USER.oid, USER.tid, AGENT, "refresh-1", "user-token-1"]) {
      expect(raw).not.toContain(leak);
    }
    const binding = custodyBindingOf(bound);
    const opened = await openUnder(world, binding, raw);
    expect(opened.ok && revealSecret(opened.value)).toBe("refresh-1");
    // Any other binding (another run, another user, another expiry) cannot open it.
    const others: readonly CustodyBinding[] = [
      { ...binding, runId: runIdOf("run-2") } as CustodyBinding,
      { ...binding, entra: { ...binding.entra, oid: "00000000-0000-4000-8000-000000000002" } } as CustodyBinding,
      { ...binding, expiresAtMs: epochMsOf(binding.expiresAtMs + 1) } as CustodyBinding,
      { ...binding, agentClientId: "agent-b" } as CustodyBinding,
    ];
    for (const other of others) expect(await openUnder(world, other, raw)).toEqual(err("unopenable"));
  });

  test("the put is under the bound's own binding, at the establishment instant", async () => {
    const world = makeWorld({ exchangeMs: 2000 });
    const bound = await establishedIn(world);
    expect(world.puts).toEqual([{ binding: custodyBindingOf(bound), nowMs: epochMsOf(T0 + 2000) }]);
    expect(world.store.liveCount()).toBe(1);
  });

  test("the custody TTL is custodyTtlSecOf(expiry, t): never past the custody cap nor the run deadline", async () => {
    const world = makeWorld({ maxSec: 3600 });
    const bound = await establishedIn(world, admittedOf(), RUN_TTL_SEC * 1000);
    expect(bound.authority.delegation.custodyExpiresAtMs).toBe(epochMsOf(T0 + 3_600_000));
    expect(custodyTtlSecOf(bound.authority.delegation.custodyExpiresAtMs, epochMsOf(T0))).toBe(3600);
  });

  test("neither the user token nor the refresh credential is on the returned authority", async () => {
    const world = makeWorld();
    const result = await establish(world, admittedOf({ token: "user-token-secret" }));
    const rendered = JSON.stringify(result);
    expect(rendered).not.toContain("user-token-secret");
    expect(rendered).not.toContain("refresh-1");
    expect(rendered).not.toContain("grant");
  });
});

// ── establishDelegation: the clock and the LC-1 guard ────────────────────────

describe("establishDelegation: one clock read after the exchange, the LC-1 guard before every put", () => {
  test("ONE clock read, taken after the exchange: a 2 s exchange never shortens the window (IN-3)", async () => {
    const world = makeWorld({ exchangeMs: 2000 });
    const bound = await establishedIn(world);
    expect(world.clockReads()).toBe(1);
    const t = epochMsOf(T0 + 2000);
    expect(bound.authority.delegation.runDeadlineMs).toBe(addDuration(t, durationOfMs(WINDOW_MS)));
    expect(bound.authority.delegation).toEqual(openDelegationWindow(t, durationOfMs(WINDOW_MS), world.leg.delegation.maxSec));
  });

  test("a failure before the exchange completes reads no clock", async () => {
    const world = makeWorld({ exchangeFault: { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } } });
    await establish(world);
    expect(world.clockReads()).toBe(0);
  });

  test("a window under one second: window-closed (IN-19), never unreachable, zero put", async () => {
    for (const windowMs of [0, 1, 500, 999]) {
      const world = makeWorld();
      expect(await establish(world, admittedOf(), windowMs)).toEqual(err({ kind: "window-closed" }));
      expectNothingWritten(world);
    }
  });

  test("a window of exactly one second establishes one second of custody", async () => {
    const world = makeWorld();
    const bound = await establishedIn(world, admittedOf(), 1000);
    expect(bound.authority.delegation.custodyExpiresAtMs).toBe(epochMsOf(T0 + 1000));
    expect(world.puts).toHaveLength(1);
  });

  test("cap-exceeded and undeclared are unreachable through it: over any window, cap and exchange time, Ok or window-closed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 2 * RUN_TTL_SEC * 1000 }),
        fc.integer({ min: 1, max: RUN_TTL_SEC }),
        fc.integer({ min: 0, max: 30_000 }),
        async (windowMs, maxSec, exchangeMs) => {
          const world = makeWorld({ maxSec, exchangeMs });
          const result = await establish(world, admittedOf(), windowMs);
          const t = epochMsOf(T0 + exchangeMs);
          if (windowMs < 1000) {
            expect(result).toEqual(err({ kind: "window-closed" }));
            expect(world.puts).toHaveLength(0);
            return;
          }
          const bound = unwrap(result);
          expect(bound.authority.delegation.runDeadlineMs).toBe(epochMsOf(t + windowMs));
          expect(bound.authority.delegation.custodyExpiresAtMs).toBe(custodyExpiryFor(t, capOf(maxSec), epochMsOf(t + windowMs)));
          expect(world.puts).toEqual([{ binding: custodyBindingOf(bound), nowMs: t }]);
        },
      ),
      { numRuns: 60 },
    );
  });
});

// ── reestablishDelegation ────────────────────────────────────────────────────

describe("reestablishDelegation: a fresh on-behalf-of, a fresh custody window, nothing written", () => {
  const reestablish = (world: World, bound: BoundAuthority<UserDelegatedAuthority>, token = "user-token-2") =>
    reestablishDelegation(world.reestablishDeps, bound, grantOf(token));

  test("a fresh exchange for the new grant; the re-established expiry is custodyExpiryFor(t, max, runDeadlineMs), the deadline unchanged", async () => {
    const world = makeWorld({ maxSec: 3600 });
    const bound = await establishedIn(world, admittedOf(), 86_400_000);
    world.setNow(T0 + 7_200_000);
    world.resetClockReads();
    const { bound: renewed, held } = unwrap(await reestablish(world, bound, "user-token-fresh"));
    const t = epochMsOf(T0 + 7_200_000);
    expect(world.exchanges.map((e) => e.user)).toEqual(["user-token-1", "user-token-fresh"]);
    expect(world.clockReads()).toBe(1);
    expect(renewed.runId).toBe(bound.runId);
    expect(renewed.authority.delegation.runDeadlineMs).toBe(bound.authority.delegation.runDeadlineMs);
    expect(renewed.authority.delegation.custodyExpiresAtMs).toBe(custodyExpiryFor(t, capOf(3600), bound.authority.delegation.runDeadlineMs));
    expect({ ...renewed.authority, delegation: bound.authority.delegation }).toEqual(bound.authority);
    expect(held.kind).toBe("held");
    expect(held.sealed.binding).toEqual(custodyBindingOf(renewed));
  });

  test("zero store writes: the record read is the establishment's, byte for byte", async () => {
    const world = makeWorld();
    const bound = await establishedIn(world);
    const before = world.custodyValue(bound.runId);
    world.setNow(T0 + 60_000);
    unwrap(await reestablish(world, bound));
    expect(world.puts).toHaveLength(1);
    expect(world.custodyValue(bound.runId)).toBe(before);
    expect(world.gets).toHaveLength(1);
  });

  test("the held opens under the re-established binding with the fresh refresh credential, and under no other", async () => {
    // The cap governs the expiry, so a later re-establishment moves it and the binding differs from establishment's.
    const world = makeWorld({ maxSec: 3600 });
    const bound = await establishedIn(world, admittedOf(), 86_400_000);
    world.setNow(T0 + 60_000);
    const { bound: renewed, held } = unwrap(await reestablish(world, bound));
    const sealed: SealedFor = held.sealed;
    const opened = await world.cipher.open(custodyBindingOf(renewed), sealed.credential);
    expect(opened.ok && revealSecret(opened.value)).toBe("refresh-2");
    expect(await world.cipher.open(custodyBindingOf(bound), sealed.credential)).toEqual(err("unopenable"));
  });

  test("every custody state permits it: absent, held and revoked", async () => {
    const world = makeWorld();
    const bound = await establishedIn(world);
    world.setNow(T0 + 1000);
    // held (establishment's record)
    expect((await reestablish(world, bound)).ok).toBe(true);
    // revoked
    const read = unwrap(await world.store.get(custodyBindingOf(bound)));
    if (read.kind !== "held") throw new Error("expected the established record");
    expect(unwrap(await world.store.revoke(read, epochMsOf(T0 + 1000)))).toBe("revoked");
    expect((await reestablish(world, bound)).ok).toBe(true);
    // absent
    await world.store.delete(bound.runId);
    expect((await reestablish(world, bound)).ok).toBe(true);
  });

  test("under one second of the run deadline left: window-closed, the guard refusing before any Reestablished", async () => {
    const world = makeWorld();
    const bound = await establishedIn(world, admittedOf(), 60_000);
    const before = world.custodyValue(bound.runId);
    for (const late of [59_001, 59_999, 60_000, 120_000]) {
      world.setNow(T0 + late);
      expect(await reestablish(world, bound)).toEqual(err({ kind: "window-closed" }));
    }
    world.setNow(T0 + 59_000);
    expect((await reestablish(world, bound)).ok).toBe(true);
    expect(world.custodyValue(bound.runId)).toBe(before);
  });

  test("a failed exchange leaves the record untouched and reads nothing", async () => {
    const fault: DelegatedGrantFault = { kind: "reauthorization-required", reason: "refused" };
    const world = makeWorld();
    const bound = await establishedIn(world);
    const before = world.custodyValue(bound.runId);
    const failing = makeWorld({ exchangeFault: fault });
    const result = await reestablishDelegation({ ...failing.reestablishDeps, custody: world.reestablishDeps.custody }, bound, grantOf("user-token-2"));
    expect(result).toEqual(err(fault));
    expect(world.gets).toHaveLength(0);
    expect(world.custodyValue(bound.runId)).toBe(before);
    expect(failing.appAcquisitions).toHaveLength(0);
  });

  test("a realm mint fault and an unresolvable identity are returned as is, with zero exchange and zero read", async () => {
    const mintFault: AppAcquisitionFault = { kind: "grant-missing", grants: [{ kind: "entra-exchange" }] };
    const identityFault = { kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] } as const;
    const bound = await establishedIn(makeWorld());
    const cases: readonly (readonly [World, EstablishmentFault])[] = [
      [makeWorld({ mintFault }), mintFault],
      [makeWorld({ identityFault }), identityFault],
    ];
    for (const [world, fault] of cases) {
      expect(await reestablish(world, bound)).toEqual(err(fault));
      expect(world.exchanges).toHaveLength(0);
      expect(world.gets).toHaveLength(0);
    }
  });

  test("a failed custody read: unreachable{custody-store}, nothing built", async () => {
    const world = makeWorld({ getFails: true });
    const established = makeWorld();
    const bound = await establishedIn(established);
    expect(await reestablish(world, bound)).toEqual(err({ kind: "unreachable", hop: "custody-store", cause: { kind: "network" } }));
  });

  test("the exchange is for the bound's first gated delegated capability, by the agent's identity", async () => {
    const world = makeWorld({ assigned: [MAIL_SEND.name] });
    const bound = await establishedIn(world, admittedOf({ delegated: [SITES_READ, MAIL_SEND] }));
    world.setNow(T0 + 1000);
    unwrap(await reestablish(world, bound));
    expect(world.exchanges.map((e) => [e.identity, e.capability])).toEqual([
      [IDENTITY, MAIL_SEND.name],
      [IDENTITY, MAIL_SEND.name],
    ]);
    expect(world.appAcquisitions).toHaveLength(0);
  });

  test("neither grant token nor refresh credential is on the Reestablished's rendering", async () => {
    const world = makeWorld();
    const bound = await establishedIn(world);
    world.setNow(T0 + 1000);
    const rendered = JSON.stringify(await reestablish(world, bound, "user-token-secret-2"));
    expect(rendered).not.toContain("user-token-secret-2");
    expect(rendered).not.toContain("refresh-2");
  });
});
