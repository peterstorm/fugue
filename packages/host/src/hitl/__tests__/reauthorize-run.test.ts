/**
 * The HITL service's re-authorization (AD-13, FR-017, FR-027), over the
 * production pieces it composes: the Redis run store and the Redis custody
 * store on one in-memory HitlRedisPort, the run-authority lifecycle over
 * establishDelegation / reestablishDelegation (only the Entra exchange
 * scripted), and the service itself. The executor is scripted per slice: a
 * park is the `awaiting-reauthorization` outcome it settles, which the
 * framework park seam and run-executor.ts's `parkOn` produce in production.
 *
 *   park (window open)    awaiting-reauthorization, custody kept, one notice
 *   park (window closed)  failed{authority-unavailable{reauthorization-required}},
 *                         no notice, audited expired once, custody released
 *   reconciliation        skips an open awaiting run, wakes a closed one
 *   reauthorizeRun        verify → reauthorize → markReauthorized (record and
 *                         custody in one fenced write) → wakeup; one audit
 *   refusals              nothing written, audited refused once
 *   racing presentations  one marked, one run-not-awaiting-reauthorization
 *   resume                reauthorized → running → completed; custody released
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { DAG_INPUT, EXECUTOR_NODE_ID, createTransformNode, dagId, defineDag, err, nodeId, ok, runId, toJson, type CapabilityBroker, type RunId } from "@fuguejs/framework";
import { compileDagToMachine, persistDagContext } from "@fuguejs/framework/advanced";
import { z } from "zod";
import { createCustodyCipher } from "../../adapters/custody-cipher.js";
import { createRedisDelegatedCustodyStore } from "../../adapters/delegated-custody-store-redis.js";
import { establishDelegation, reestablishDelegation } from "../../adapters/delegation-establishment.js";
import { createRunAuthorityLifecycle } from "../../adapters/run-authority-lifecycle.js";
import type { AgentClientId, Team } from "../../domain/auth.js";
import type {
  AcquiredCredential,
  DelegatedGrantFault,
  EntraAgentAuthority,
  EntraIdentityRef,
  ExpiresInSec,
  FederatedAssertion,
  RealmAssertionMint,
} from "../../domain/capability-authority-contract.js";
import { classifyCapabilities, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import type { DelegatedAudienceAnswer, ReauthorizeRunRefusal, VerifyReauthorizationFn } from "../../domain/delegated-custody-contract.js";
import { parseCustodySeconds } from "../../domain/delegated-custody.js";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { custodyKeyOf } from "../../domain/port/delegated-custody-store.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import { accessOf, originOf, serializeRunAuthority, unbrokeredAccessOf } from "../../domain/run-authority.js";
import type {
  AdmittedRun,
  CustodyKeyring,
  DelegatingEntraLeg,
  EntraClientId,
  EntraLeg,
  EntraObjectId,
  EntraTenantId,
  EpochMs,
  RealmSubject,
  RunAuthorityIdentity,
  VerifiedDelegationGrant,
} from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";
import type { HitlRedisPort, LogPort, RedisExpiry } from "../../ports.js";
import { createRedisDecisionStore } from "../adapters/decision-store.js";
import { createRedisRunStore } from "../adapters/run-store.js";
import { createRunLeaseAuthority } from "../ports.js";
import type { RunExecOutcome, RunExecutionRequest, RunLease } from "../ports.js";
import { createHitlRunService } from "../service.js";
import type { RunNotification } from "../types.js";

// ── One delegated run ────────────────────────────────────────────────────────

const ESTABLISHED_AT = 1_950_000_000_000;
const RUN_TTL_SEC = 604_800;
const tenant = "reauth-run-tenant" as TenantId;
const agent = "agent-reauth-run" as AgentClientId;
const agentEntra = "6e6e6e6e-0000-4000-8000-00000000006e" as EntraClientId;
const entraTenant = "6f6f6f6f-0000-4000-8000-00000000006f" as EntraTenantId;
const person = { realmSub: "realm-sub-reauth-run" as RealmSubject, entra: { oid: "6d6d6d6d-0000-4000-8000-00000000006d" as EntraObjectId, tid: entraTenant } };
const OWNER = "reauth-owners" as Team;
const PARKED = { kind: "awaiting-reauthorization", nodeId: nodeId("read"), capability: "msgraph:sites.read", reason: "refused" } as const;
const HEADER = "X-Fugue-Delegated-Authorization";

/** Sentinels: none may appear on any record, notice, audit record or log line. */
const SENTINEL = { first: "sentinel-first-user-token", second: "sentinel-second-user-token", refresh: "sentinel-refresh" } as const;

const catalog = (() => {
  const parsed = parseCapabilityCatalog({ [PARKED.capability]: { authority: "delegated", resource: "graph" } });
  if (!parsed.ok) throw new Error("catalog");
  return parsed.value;
})();

const delegatingAccess = (() => {
  const classified = classifyCapabilities(catalog, [{ nodeId: PARKED.nodeId, capability: PARKED.capability }]);
  const access = classified.ok ? accessOf(classified.value) : undefined;
  if (access?.kind !== "delegating") throw new Error("delegating access");
  return access;
})();

const presented = (token: string): VerifiedDelegationGrant =>
  ({ token: redactSecret(token), claims: { principal: person.entra, client: agentEntra, expiresAtMs: epochMsOf(ESTABLISHED_AT + 30 * 86_400_000) } }) as unknown as VerifiedDelegationGrant;

/** Test-only: an AdmittedRun as admitRunAuthority would build it. */
const delegatedRun = (id: string): AdmittedRun =>
  ({
    runId: runId(id),
    dagId: dagId("reauth-run-dag"),
    ownerTeam: OWNER,
    plan: { kind: "user-delegated-pending", agentClientId: agent, initiator: person, access: delegatingAccess, grant: presented(SENTINEL.first) },
  }) as AdmittedRun;

const leg: DelegatingEntraLeg = (() => {
  const max = parseCustodySeconds(RUN_TTL_SEC, RUN_TTL_SEC);
  if (!max.ok) throw new Error("custody seconds");
  return {
    kind: "wired",
    directory: { model: "app-registration", tenant: entraTenant, agents: new Map([[agent, agentEntra]]) },
    delegation: {
      kind: "wired",
      maxSec: max.value,
      scope: "access_as_user",
      clients: new Set(),
      keys: { active: "kr", keys: new Map([["kr", crypto.getRandomValues(new Uint8Array(32))]]) } as unknown as CustodyKeyring,
    },
  } as unknown as DelegatingEntraLeg;
})();

/** A real checkpoint: the one-node DAG's initial envelope, as the executor seeds it. */
const SEEDED_CHECKPOINT = (() => {
  const read = createTransformNode({ id: "read", inputSchema: z.unknown(), outputSchema: z.unknown(), transform: () => ok(null) });
  const dag = defineDag({ id: "reauth-run-dag", nodes: { read }, edges: [{ from: DAG_INPUT, to: "read" }], outputNodeId: "read" });
  const compiled = compileDagToMachine(dag, {});
  if (!compiled.ok) throw new Error("compile");
  return toJson({ state: compiled.value.initialState, context: persistDagContext(compiled.value.initialContext, dag) });
})();

/** The one controlled clock: the lifecycle, the run store and the Redis TTLs all read it. */
const clock = {
  now: (): EpochMs => epochMsOf(Date.now()),
  set: (atMs: number): void => void setSystemTime(new Date(atMs)),
};
afterEach(() => void setSystemTime());

/**
 * An in-memory HitlRedisPort over one string keyspace with TTLs read against
 * the controlled clock: each guarded write checks and writes in one step, as
 * the WATCH/MULTI transaction does.
 */
const createMemoryRedis = () => {
  const strings = new Map<string, { value: string; expiresAtMs: number | undefined }>();
  const sets = new Map<string, Set<string>>();
  const live = (key: string): string | undefined => {
    const stored = strings.get(key);
    if (stored === undefined) return undefined;
    if (stored.expiresAtMs !== undefined && stored.expiresAtMs <= Date.now()) {
      strings.delete(key);
      return undefined;
    }
    return stored.value;
  };
  const expiryOf = (opts: { readonly expiresInSec?: number; readonly expiresInMs?: number } | undefined): number | undefined => {
    if (opts?.expiresInMs !== undefined) return Date.now() + opts.expiresInMs;
    return opts?.expiresInSec !== undefined ? Date.now() + opts.expiresInSec * 1000 : undefined;
  };
  const put = (key: string, value: string, opts?: RedisExpiry | { readonly expiresInSec?: number }): void =>
    void strings.set(key, { value, expiresAtMs: expiryOf(opts) });
  type Guard = { readonly key: string; readonly expectedValue: string };
  type Write = { readonly key: string; readonly value: string; readonly opts: RedisExpiry };
  /** Every write, or none: the guards are read and the writes made in one step. */
  const guarded = async (guards: readonly Guard[], writes: readonly Write[]) => {
    if (guards.some((g) => live(g.key) !== g.expectedValue)) return ok(false);
    writes.forEach((w) => put(w.key, w.value, w.opts));
    return ok(true);
  };
  const redis: HitlRedisPort = {
    get: async (key) => ok(live(key) ?? null),
    del: async (key, ...more) => ok([key, ...more].filter((k) => live(k) !== undefined && strings.delete(k)).length),
    sAdd: async (key, member) => {
      const set = sets.get(key) ?? new Set<string>();
      const added = set.has(member) ? 0 : 1;
      sets.set(key, set.add(member));
      return ok(added);
    },
    sRem: async (key, member) => ok(sets.get(key)?.delete(member) === true ? 1 : 0),
    sMembers: async (key) => ok([...(sets.get(key) ?? [])]),
    setNx: async (key, value, opts) => (live(key) === undefined ? guarded([], [{ key, value, opts: { expiresInSec: opts?.expiresInSec ?? 86_400 } }]) : ok(false)),
    compareAndDelete: async (key, expected) => ok(live(key) === expected && strings.delete(key)),
    compareAndExpire: (key, expectedValue, expiresInSec) => guarded([{ key, expectedValue }], [{ key, value: expectedValue, opts: { expiresInSec } }]),
    setIfValue: (guardKey, expectedValue, key, value, opts) => guarded([{ key: guardKey, expectedValue }], [{ key, value, opts }]),
    setAllIfValues: (guards, writes) => guarded(guards, writes),
    setNxIfPresent: async (guardKey, key, value, opts) => {
      if (live(guardKey) === undefined) return ok("not-present" as const);
      if (live(key) !== undefined) return ok("exists" as const);
      put(key, value, opts);
      return ok("created" as const);
    },
  };
  return {
    redis,
    entries: (prefix: string) =>
      [...strings.keys()]
        .filter((k) => k.startsWith(prefix))
        .flatMap((key) => {
          const value = live(key);
          return value === undefined ? [] : [{ key, value }];
        }),
    ttlSecOf: (key: string): number | undefined => {
      const stored = live(key) === undefined ? undefined : strings.get(key);
      return stored?.expiresAtMs === undefined ? undefined : Math.floor((stored.expiresAtMs - Date.now()) / 1000);
    },
  };
};

type LogLine = { readonly msg: string; readonly data: Record<string, unknown> | undefined };

const capturing = (): LogPort & { readonly lines: LogLine[] } => {
  const lines: LogLine[] = [];
  const push = (msg: string, data?: Record<string, unknown>): void => void lines.push({ msg, data });
  return { lines, info: push, warn: push, error: push };
};

const DELEGATION_REAUTHORIZATION = "delegation-reauthorization";

const initiatorIdentity: RunAuthorityIdentity = { kind: "user", sub: person.realmSub, azp: "realm-client", entra: person.entra };

// ── The world ────────────────────────────────────────────────────────────────

type Scripted = {
  /** The next slice outcomes, in order; a slice past them completes. */
  outcomes: RunExecOutcome[];
  /** The verifier's answer for the next presentation; undefined verifies the grant. */
  verify: Awaited<ReturnType<VerifyReauthorizationFn>> | undefined;
  /** The Entra on-behalf-of exchange's fault, if any. */
  exchange: DelegatedGrantFault | undefined;
  /** Whether the notifier fails its delivery. */
  notifyFails: boolean;
  /** Whether the verifier throws (a defect past its Result contract). */
  verifyThrows: boolean;
  /** Where the clock stands when the run store commits, if time passed since the re-establishment. */
  commitAtMs: number | undefined;
};

const unitCredential = (token: string): AcquiredCredential => ({ accessToken: redactSecret(token), expiresInSec: 600 as ExpiresInSec }) as AcquiredCredential;

const buildWorld = () => {
  clock.set(ESTABLISHED_AT);
  const memory = createMemoryRedis();
  const redis = memory.redis;
  const scripted: Scripted = { outcomes: [], verify: undefined, exchange: undefined, notifyFails: false, verifyThrows: false, commitAtMs: undefined };
  const audit = capturing();
  const logger = capturing();
  const notices: RunNotification[] = [];
  const enqueued: RunId[] = [];
  const releases: RunId[] = [];
  const slices: RunExecutionRequest[] = [];
  const verified: { readonly identity: RunAuthorityIdentity }[] = [];
  let exchanges = 0;
  const entra: EntraAgentAuthority = {
    establishDelegation: async (_identity, _assertion, grant) => {
      if (scripted.exchange !== undefined) return err(scripted.exchange);
      exchanges += 1;
      return ok({ refresh: redactSecret(`${SENTINEL.refresh}-${exchanges}-${revealSecret(grant.token)}`), access: unitCredential("delegated-access") });
    },
    acquireApp: async () => ok(unitCredential("never-app")),
    redeemDelegation: async () => ok(unitCredential("never-redeemed")),
  };
  const mint: RealmAssertionMint = {
    mintFederationAssertion: async (_agent, capability) => ok({ capability, token: redactSecret("federated") } as FederatedAssertion),
  };
  const custody = createRedisDelegatedCustodyStore(redis, tenant);
  const shared = {
    identityOf: () => ok({ model: "app-registration", tenant: entraTenant, identity: agentEntra } as EntraIdentityRef),
    assignedScopes: () => new Set([PARKED.capability]),
    mint,
    entra,
    cipher: createCustodyCipher(leg.delegation.keys),
    leg,
    now: clock.now,
  };
  const lifecycle = createRunAuthorityLifecycle({
    establish: (admitted, window) => establishDelegation({ ...shared, custody }, admitted, window),
    reestablish: (bound, grant) => reestablishDelegation({ ...shared, custody }, bound, grant),
    brokering: { kind: "brokered", catalog, entra: { kind: "dark" } as unknown as EntraLeg },
    capabilityAuthority: { forRun: (bound) => ({ broker: {} as unknown as CapabilityBroker, origin: originOf(bound.authority) }) },
    custody: {
      delete: async (id) => {
        releases.push(id);
        return custody.delete(id);
      },
    },
    logger,
    now: clock.now,
  });
  const leases = createRunLeaseAuthority();
  const redisRunStore = createRedisRunStore(redis, tenant, { ttlSec: RUN_TTL_SEC }, leases.verifier, logger);
  const runStore = {
    ...redisRunStore,
    markReauthorized: (...args: Parameters<typeof redisRunStore.markReauthorized>) => {
      if (scripted.commitAtMs !== undefined) clock.set(scripted.commitAtMs);
      return redisRunStore.markReauthorized(...args);
    },
  };
  const service = createHitlRunService({
    runStore,
    runQueue: {
      enqueue: async (id) => {
        enqueued.push(id);
        return ok(undefined);
      },
    },
    decisions: createRedisDecisionStore(redis, tenant, { ttlSec: RUN_TTL_SEC }, logger),
    notifier: {
      notify: async (notification) => {
        notices.push(notification);
        return scripted.notifyFails ? err({ kind: "notification-failed", operation: "scripted" }) : ok(undefined);
      },
    },
    executor: {
      seedCheckpoint: async () => ok(SEEDED_CHECKPOINT),
      run: async (req) => {
        slices.push(req);
        return ok(scripted.outcomes.shift() ?? { kind: "completed", output: "done" });
      },
    },
    clock: Date.now,
    runAuthority: {
      lifecycle,
      verifyReauthorization: async (_bound, identity) => {
        if (scripted.verifyThrows) throw new Error("verifier defect");
        verified.push({ identity });
        return scripted.verify ?? ok(presented(SENTINEL.second));
      },
      delegatedAudience: (who): DelegatedAudienceAnswer =>
        who === agent ? { kind: "audience", audience: agentEntra } : { kind: "agent-unmapped", agentClientId: who },
    },
    runTtl: durationOfSeconds(RUN_TTL_SEC),
    tenant,
    logger,
    audit,
  });

  let leaseCount = 0;
  /** A worker pass under a freshly issued lease whose token Redis holds, as the queue worker takes it. */
  const pass = async (id: RunId): Promise<void> => {
    const owner = `worker-${++leaseCount}`;
    const lockKey = `fugue:${tenant}:hitl:lock:${id}`;
    await redis.setNx(lockKey, owner, { expiresInSec: 60 });
    const lease: RunLease = leases.issuer.issue(id, owner, new AbortController().signal);
    const processed = await service.processRun(lease);
    await redis.compareAndDelete(lockKey, owner);
    if (!processed.ok) throw new Error(`processRun failed: ${JSON.stringify(processed.error)}`);
  };

  const started = async (id: string): Promise<RunId> => {
    const result = await service.startRun(delegatedRun(id), {});
    if (!result.ok) throw new Error(`startRun failed: ${JSON.stringify(result.error)}`);
    return result.value.runId;
  };

  /** Start, then park the first slice awaiting re-authorization. */
  const parked = async (id: string): Promise<RunId> => {
    const rid = await started(id);
    scripted.outcomes.push({ ...PARKED });
    await pass(rid);
    return rid;
  };

  const record = (id: RunId): Record<string, unknown> => {
    const raw = memory.entries(`fugue:${tenant}:hitl:run:${id}`)[0]?.value;
    if (raw === undefined) throw new Error("no run record");
    const parsed: unknown = JSON.parse(raw);
    return z.record(z.string(), z.unknown()).parse(parsed);
  };
  const delegationOf = (id: RunId) =>
    z.object({ delegation: z.object({ runDeadlineMs: z.number(), custodyExpiresAtMs: z.number() }) }).parse(record(id).authority).delegation;
  const statusOf = (id: RunId): unknown => z.object({ kind: z.string() }).parse(record(id).status).kind;
  const custodyAtRest = (id: RunId) => memory.entries(custodyKeyOf(tenant, id));
  const reauthorizationAudits = (id: RunId) =>
    audit.lines.filter((l) => l.msg === DELEGATION_REAUTHORIZATION && l.data?.runId === id).map((l) => l.data);

  const present = (id: RunId, identity: RunAuthorityIdentity = initiatorIdentity) =>
    service.reauthorizeRun(id, { identity, header: { kind: "present", token: redactSecret(SENTINEL.second) } });

  /**
   * Rewrite a parked run's stored authority, in place, as one that brokers
   * no agent: a corrupt or hand-edited record, since no admission or settle
   * parks a run that delegates nothing.
   */
  const strippedOfDelegation = async (id: RunId): Promise<void> => {
    const key = `fugue:${tenant}:hitl:run:${id}`;
    const raw = memory.entries(key)[0]?.value;
    if (raw === undefined) throw new Error("no run record");
    const unbrokered = serializeRunAuthority({ kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) });
    const rewritten = JSON.stringify({ ...record(id), authority: unbrokered });
    const written = await redis.setAllIfValues([{ key, expectedValue: raw }], [{ key, value: rewritten, opts: { expiresInSec: RUN_TTL_SEC } }]);
    if (!written.ok || !written.value) throw new Error("could not rewrite the run record");
  };

  return {
    memory,
    service,
    scripted,
    audit,
    logger,
    notices,
    enqueued,
    releases,
    slices,
    verified,
    exchanges: () => exchanges,
    pass,
    started,
    parked,
    record,
    statusOf,
    deadlineOf: (id: RunId) => epochMsOf(delegationOf(id).runDeadlineMs),
    custodyExpiryOf: (id: RunId) => delegationOf(id).custodyExpiresAtMs,
    custodyAtRest,
    reauthorizationAudits,
    present,
    strippedOfDelegation,
  };
};

type World = ReturnType<typeof buildWorld>;

/** No credential sentinel on any record, notice, audit or log line. */
const assertNoSentinel = (world: World): void => {
  const text = JSON.stringify([world.memory.entries(`fugue:${tenant}:hitl:`), world.notices, world.audit.lines, world.logger.lines]);
  for (const needle of Object.values(SENTINEL)) expect(text).not.toContain(needle);
};

// ── Park ─────────────────────────────────────────────────────────────────────

describe("park (AD-13)", () => {
  test("AS-034: a parked slice settles awaiting-reauthorization{node, capability, reason}, keeps custody, and sends one reauthorization-required notice to the owner team with the open view", async () => {
    const world = buildWorld();
    const id = await world.parked("park-open");
    expect(world.record(id).status).toEqual(PARKED);
    expect(world.custodyAtRest(id)).toHaveLength(1);
    expect(world.releases).toEqual([]);
    expect(world.notices).toEqual([
      {
        kind: "reauthorization-required",
        runId: id,
        dagId: dagId("reauth-run-dag"),
        ownerTeam: OWNER,
        status: PARKED,
        view: { until: world.deadlineOf(id), window: "open", audience: { kind: "audience", audience: agentEntra }, header: HEADER, endpoint: `/runs/${id}/delegation` },
      },
    ]);
    expect(world.reauthorizationAudits(id)).toEqual([]);
    assertNoSentinel(world);
  });

  test("AS-034: getRun presents the parked run's open window: until the run deadline, the owner's delegated audience for the recorded agent, the header and the endpoint", async () => {
    const world = buildWorld();
    const id = await world.parked("park-view");
    const view = await world.service.getRun(id);
    if (!view.ok || view.value === null) throw new Error("no view");
    expect(view.value.record.status).toEqual(PARKED);
    expect("reauthorization" in view.value ? view.value.reauthorization : undefined).toEqual({
      until: world.deadlineOf(id),
      window: "open",
      audience: { kind: "audience", audience: agentEntra },
      header: HEADER,
      endpoint: `/runs/${id}/delegation`,
    });
  });

  test("FR-027: past the run deadline the view is closed and names nothing to present", async () => {
    const world = buildWorld();
    const id = await world.parked("park-view-closed");
    const deadline = world.deadlineOf(id);
    clock.set(deadline - 999);
    const view = await world.service.getRun(id);
    if (!view.ok || view.value === null) throw new Error("no view");
    expect("reauthorization" in view.value ? view.value.reauthorization : undefined).toEqual({ until: deadline, window: "closed" });
  });

  test("AS-034: a failed notice delivery is logged and leaves the run parked", async () => {
    const world = buildWorld();
    world.scripted.notifyFails = true;
    const id = await world.parked("park-notify-fails");
    expect(world.statusOf(id)).toBe("awaiting-reauthorization");
    expect(world.logger.lines.filter((l) => l.msg.includes("re-authorization notice") && l.data?.runId === id)).toHaveLength(1);
  });

  test("FR-027: a park whose window already closed settles failed{authority-unavailable{reauthorization-required}} with no notice, audited expired once, and releases custody", async () => {
    const world = buildWorld();
    const id = await world.started("park-closed");
    clock.set(world.deadlineOf(id) - 500);
    world.scripted.outcomes.push({ ...PARKED });
    await world.pass(id);
    expect(world.record(id).status).toEqual({
      kind: "failed",
      error: {
        kind: "authority-unavailable",
        agentClientId: agent,
        scope: PARKED.capability,
        cause: { kind: "reauthorization-required", reason: PARKED.reason },
      },
    });
    expect(world.notices).toEqual([]);
    expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "expired" }]);
    expect(world.releases).toEqual([id]);
    expect(world.custodyAtRest(id)).toHaveLength(0);
  });

  test("AS-027: reconciliation skips an open awaiting run, then wakes it once closed; the wake settles it failed, audited expired once, and no credential remains", async () => {
    const world = buildWorld();
    const id = await world.parked("park-sweep");
    expect(await world.service.reconcileActiveRuns()).toEqual(ok([]));
    // A spurious wake of an open awaiting run does nothing.
    await world.pass(id);
    expect(world.statusOf(id)).toBe("awaiting-reauthorization");

    // Under one second of the window left: closed, while the record (written at the deadline's start) still lives.
    clock.set(world.deadlineOf(id) - 500);
    expect(await world.service.reconcileActiveRuns()).toEqual(ok([{ kind: "woken", runId: id }]));
    await world.pass(id);
    expect(world.statusOf(id)).toBe("failed");
    await world.pass(id);
    expect(await world.service.reconcileActiveRuns()).toEqual(ok([]));
    expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "expired" }]);
    expect(world.releases).toEqual([id]);
    expect(world.custodyAtRest(id)).toHaveLength(0);
    expect(world.slices).toHaveLength(1);
  });
});

// ── Re-authorization ─────────────────────────────────────────────────────────

describe("reauthorizeRun (AD-13)", () => {
  test("AS-041: the initiator's presentation re-establishes custody and the record in one write: reauthorized at the parked node, deadline unchanged, custody TTL never above the record's, one accepted audit, one wakeup", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-accepted");
    const deadline = world.deadlineOf(id);
    world.enqueued.length = 0;
    clock.set(ESTABLISHED_AT + 86_400_000);

    expect(await world.present(id)).toEqual(ok(undefined));

    expect(world.record(id).status).toEqual({ kind: "reauthorized", nodeId: PARKED.nodeId });
    expect(world.deadlineOf(id)).toBe(deadline);
    expect(world.custodyExpiryOf(id)).toBe(deadline);
    const custodyTtl = world.memory.ttlSecOf(custodyKeyOf(tenant, id));
    expect(custodyTtl).toBe(Math.floor((world.custodyExpiryOf(id) - Date.now()) / 1000));
    expect(custodyTtl ?? Infinity).toBeLessThanOrEqual(world.memory.ttlSecOf(`fugue:${tenant}:hitl:run:${id}`) ?? 0);
    expect(world.exchanges()).toBe(2);
    expect(world.verified).toEqual([{ identity: initiatorIdentity }]);
    expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "accepted" }]);
    expect(world.enqueued).toEqual([id]);
    expect(world.releases).toEqual([]);
    assertNoSentinel(world);
  });

  test("AS-026: a re-authorized run resumes at its parked node on behalf of the original initiator and completes; custody is released once at the end", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-resume");
    expect(await world.present(id)).toEqual(ok(undefined));
    await world.pass(id);
    expect(world.statusOf(id)).toBe("completed");
    expect(world.slices).toHaveLength(2);
    const resumed = world.slices[1]?.authority.authority;
    expect(resumed?.kind === "user-delegated" ? resumed.initiator : undefined).toEqual(person);
    expect(resumed?.kind === "user-delegated" ? resumed.agentClientId : undefined).toBe(agent);
    expect(world.releases).toEqual([id]);
    expect(world.custodyAtRest(id)).toHaveLength(0);
  });

  test("AS-028: the re-authorized authority keeps the initiator, agent and access the run started with; only the custody expiry renews", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-same-person");
    const before = world.record(id).authority;
    clock.set(ESTABLISHED_AT + 3_600_000);
    expect(await world.present(id)).toEqual(ok(undefined));
    const after = world.record(id).authority;
    const withoutWindow = (authority: unknown) => ({ ...z.record(z.string(), z.unknown()).parse(authority), delegation: undefined });
    expect(withoutWindow(after)).toEqual(withoutWindow(before));
  });

  const refusals: readonly { readonly name: string; readonly arrange: (s: Scripted) => void; readonly refusal: ReauthorizeRunRefusal["kind"] }[] = [
    {
      name: "another identity",
      arrange: (s) => void (s.verify = err({ kind: "reauthorization-initiator-mismatch", field: "identity" })),
      refusal: "reauthorization-initiator-mismatch",
    },
    { name: "a token failing a run-start check", arrange: (s) => void (s.verify = err({ kind: "delegated-token-invalid", reason: "audience" })), refusal: "delegated-token-invalid" },
    {
      name: "no delegated header",
      arrange: (s) => void (s.verify = err({ kind: "reauthorization-token-required", audience: agentEntra })),
      refusal: "reauthorization-token-required",
    },
    { name: "the agent having left the directory", arrange: (s) => void (s.verify = err({ kind: "reauthorization-agent-unmapped" })), refusal: "reauthorization-agent-unmapped" },
    {
      name: "Entra refusing the new on-behalf-of exchange",
      arrange: (s) => void (s.exchange = { kind: "reauthorization-required", reason: "refused" }),
      refusal: "delegation-not-established",
    },
  ];

  for (const row of refusals) {
    test(`AS-041: a presentation refused for ${row.name} writes nothing and is audited refused once`, async () => {
      const world = buildWorld();
      const id = await world.parked(`reauth-refused-${row.refusal}`);
      const recordBefore = world.record(id);
      const custodyBefore = world.custodyAtRest(id);
      world.enqueued.length = 0;
      row.arrange(world.scripted);

      const answer = await world.present(id);

      const refusal = !answer.ok && answer.error.kind === "run-authority-refused" ? answer.error.refusal : undefined;
      expect(refusal?.kind).toBe(row.refusal);
      expect(world.record(id)).toEqual(recordBefore);
      expect(world.custodyAtRest(id)).toEqual(custodyBefore);
      expect(world.enqueued).toEqual([]);
      expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "refused", refusal }]);
      assertNoSentinel(world);
    });
  }

  test("IN-13: a commit reached with under one second of the re-established window left is refused reauthorization-window-closed: nothing written, the run stays awaiting, audited refused once, no wakeup", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-commit-window-closed");
    const recordBefore = world.record(id);
    const custodyBefore = world.custodyAtRest(id);
    world.enqueued.length = 0;
    world.scripted.commitAtMs = world.deadlineOf(id) - 500;

    expect(await world.present(id)).toEqual(err({ kind: "run-authority-refused", refusal: { kind: "reauthorization-window-closed" } }));

    expect(world.record(id)).toEqual(recordBefore);
    expect(world.statusOf(id)).toBe("awaiting-reauthorization");
    expect(world.custodyAtRest(id)).toEqual(custodyBefore);
    expect(world.enqueued).toEqual([]);
    expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "refused", refusal: { kind: "reauthorization-window-closed" } }]);
    expect(world.exchanges()).toBe(2);
    assertNoSentinel(world);
  });

  test("FR-027: a run not awaiting re-authorization is refused run-not-awaiting-reauthorization before any verification, audited refused once, nothing written", async () => {
    const world = buildWorld();
    const id = await world.started("reauth-not-awaiting");
    const recordBefore = world.record(id);
    expect(await world.present(id)).toEqual(err({ kind: "run-not-awaiting-reauthorization", runId: id }));
    expect(world.verified).toEqual([]);
    expect(world.record(id)).toEqual(recordBefore);
    expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "refused", refusal: { kind: "run-not-awaiting-reauthorization" } }]);
  });

  test("FR-027: an unknown run is refused run-not-awaiting-reauthorization, audited refused once", async () => {
    const world = buildWorld();
    const id = runId("reauth-unknown");
    expect(await world.present(id)).toEqual(err({ kind: "run-not-awaiting-reauthorization", runId: id }));
    expect(world.reauthorizationAudits(id)).toEqual([{ runId: id, outcome: "refused", refusal: { kind: "run-not-awaiting-reauthorization" } }]);
  });

  test("AS-041: two concurrent presentations: one marks the run, the other is run-not-awaiting-reauthorization; one wakeup; each audited once", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-race");
    world.enqueued.length = 0;
    const answers = await Promise.all([world.present(id), world.present(id)]);
    expect(answers.filter((a) => a.ok)).toHaveLength(1);
    expect(answers.filter((a) => !a.ok)).toEqual([err({ kind: "run-not-awaiting-reauthorization", runId: id })]);
    expect(world.statusOf(id)).toBe("reauthorized");
    expect(world.custodyAtRest(id)).toHaveLength(1);
    expect(world.enqueued).toEqual([id]);
    expect(world.reauthorizationAudits(id).map((a) => a?.outcome).sort()).toEqual(["accepted", "refused"]);
    // One process sequences a run's presentations: the loser read the winner's
    // commit, so it was neither verified nor exchanged.
    expect(world.verified).toHaveLength(1);
    expect(world.exchanges()).toBe(2); // the run start, then one re-authorization
  });

  test("AS-041: presentations for different runs are not sequenced behind each other: both are accepted concurrently", async () => {
    const world = buildWorld();
    const first = await world.parked("reauth-parallel-a");
    const second = await world.parked("reauth-parallel-b");
    const atPark = world.exchanges();
    const answers = await Promise.all([world.present(first), world.present(second)]);
    expect(answers).toEqual([ok(undefined), ok(undefined)]);
    expect([world.statusOf(first), world.statusOf(second)]).toEqual(["reauthorized", "reauthorized"]);
    expect(world.exchanges() - atPark).toBe(2);
  });

  test("a presentation that throws does not wedge the run's sequence: the next presentation is still decided", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-after-throw");
    world.scripted.verifyThrows = true;
    const thrown = await world.present(id);
    expect(thrown.ok ? undefined : thrown.error.kind).toBe("internal-invariant-violated");
    world.scripted.verifyThrows = false;
    expect(await world.present(id)).toEqual(ok(undefined));
    expect(world.statusOf(id)).toBe("reauthorized");
  });

  test("a parked record holding no delegated authority is an internal invariant breach: unaudited, logged once, nothing verified or written; its status poll refuses it the same way", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-undelegated");
    await world.strippedOfDelegation(id);
    const recordBefore = world.record(id);
    const custodyBefore = world.custodyAtRest(id);
    const auditsBefore = world.audit.lines.length;
    const errorsBefore = world.logger.lines.length;
    world.enqueued.length = 0;

    const answered = await world.present(id);

    expect(answered.ok ? undefined : answered.error.kind).toBe("internal-invariant-violated");
    expect(world.verified).toEqual([]);
    expect(world.record(id)).toEqual(recordBefore);
    expect(world.custodyAtRest(id)).toEqual(custodyBefore);
    expect(world.enqueued).toEqual([]);
    expect(world.audit.lines.slice(auditsBefore)).toEqual([]);
    expect(world.logger.lines.slice(errorsBefore)).toEqual([
      { msg: "hitl: re-authorization failed before its outcome was decided — not audited", data: { runId: id, error: "internal-invariant-violated" } },
    ]);

    const polled = await world.service.getRun(id);
    expect(polled.ok ? undefined : polled.error).toMatchObject({
      kind: "internal-invariant-violated",
      message: "a run awaiting re-authorization holds no delegated authority",
    });
  });

  test("a woken parked record that brokers no agent settles failed as the broken invariant, never authority-unavailable naming a blank agent client", async () => {
    const world = buildWorld();
    const id = await world.parked("park-unbrokered");
    await world.strippedOfDelegation(id);
    const errorsBefore = world.logger.lines.length;

    await world.pass(id);

    expect(world.record(id).status).toEqual({
      kind: "failed",
      error: {
        kind: "node-crash",
        retriability: "non-retriable",
        nodeId: EXECUTOR_NODE_ID,
        message: "host invariant violated: a run that brokers no agent was parked awaiting re-authorization",
      },
    });
    expect(world.logger.lines.slice(errorsBefore)).toContainEqual({
      msg: "hitl: a run that brokers no agent was found parked — settling it failed",
      data: { runId: id },
    });
    expect(world.releases).toContain(id);
  });

  test("FR-027: a presentation whose record was evicted after it parked is run-not-awaiting-reauthorization and writes no custody", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-evicted");
    const custodyBefore = world.custodyAtRest(id);
    await world.memory.redis.del(`fugue:${tenant}:hitl:run:${id}`);
    expect(await world.present(id)).toEqual(err({ kind: "run-not-awaiting-reauthorization", runId: id }));
    expect(world.custodyAtRest(id)).toEqual(custodyBefore);
  });

  test("AS-020: re-authorization obtains a new on-behalf-of credential for the same initiator through the agent's identity, sealed under the renewed binding", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-obo");
    const custodyBefore = world.custodyAtRest(id)[0]?.value;
    expect(await world.present(id)).toEqual(ok(undefined));
    expect(world.exchanges()).toBe(2);
    const custodyAfter = world.custodyAtRest(id)[0]?.value;
    expect(z.object({ kind: z.literal("held") }).passthrough().safeParse(JSON.parse(custodyAfter ?? "null")).success).toBe(true);
    expect(custodyAfter).not.toBe(custodyBefore);
  });

  test("AS-038: across park, refusal, re-authorization and completion no credential sentinel reaches a record, notice, audit or log line", async () => {
    const world = buildWorld();
    const id = await world.parked("reauth-sentinels");
    world.scripted.verify = err({ kind: "delegated-token-invalid", reason: "signature" });
    await world.present(id);
    world.scripted.verify = undefined;
    expect(await world.present(id)).toEqual(ok(undefined));
    await world.pass(id);
    expect(world.statusOf(id)).toBe("completed");
    assertNoSentinel(world);
  });
});
