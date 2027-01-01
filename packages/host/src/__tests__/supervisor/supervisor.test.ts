/**
 * Supervisor end-to-end-ish tests with fakes (US3, FR-001/002/004/005/022/023,
 * FR-040/041).
 *
 * Covers:
 *   - authenticated KNOWN tenant routes + proxies (signed header reaches worker).
 *   - unknown identity → 404, no cross-tenant leakage.
 *   - degraded registry → 404 for NEW runs (admission fails closed) while a
 *     separate in-flight/status path (lookup) is unaffected.
 *   - the supervisor holds NO tenant secret (deps carry only auth/registry/
 *     routing/lifecycle — assert no secrets channel).
 *
 * createSupervisor starts a Bun.serve listener, so these tests target the
 * exposed `handle` directly (the same function wired into `fetch`) to avoid
 * binding a real port, and stop the server immediately.
 */

import { describe, it, expect } from "bun:test";
import {
  authenticateIdentity,
  presenceFromEnsure,
  assertNoTenantSecrets,
  buildLivenessResponse,
  buildReadinessResponse,
} from "../../supervisor/supervisor.js";
import { booting, bootComplete, redisDied, beginDrain, drainComplete, syncStarted } from "../../domain/host-state.js";
import type { HostState } from "../../domain/host-state.js";
import { emptyRegistry } from "../../domain/registry.js";
import { gitSha } from "@fuguejs/framework";
import type { AuthDeps, AdmissionPort, SupervisorDeps } from "../../supervisor/supervisor.js";
import type { WorkerLifecyclePort } from "../../supervisor/lifecycle/spawn-port.js";
import { fakeWorkerLifecycle } from "../fixtures/worker-lifecycle-fake.js";
import { createSupervisor, createTerminationHandler } from "../../supervisor/supervisor.js";
import { TENANT_HEADER_NAME } from "../../domain/tenant-header.js";
import type { UdsTransport } from "../../supervisor/uds-proxy.js";
// Canonical verifier (the proxy no longer re-implements one — it imports the
// shared signer; the worker side uses exactly this verifier).
import { deriveWorkerHmacKey, verifyTenantHeader } from "../../domain/tenant-header.js";
import { ok, err } from "@fuguejs/framework";
import { markTenant, tenantId } from "../../domain/tenant.js";
import type { Tenant, TenantId, TenantRegistryView } from "../../domain/tenant.js";
import type { AdmissionDecision } from "../../supervisor/routing.js";
import type { TokenStorePort, LogPort, RedisConnectivityPort } from "../../ports.js";
import { formatHostError, httpStatusFor, retryAfterSeconds, tenantOverQuota, workerUnavailable } from "../../domain/host-error.js";
import { markSignatureVerified, markTeam } from "../../domain/auth.js";
import type { RealmJwtClaims, SignatureVerifiedClaims } from "../../domain/auth.js";
import type { RealmJwtDeps } from "../../http/middleware/auth.js";
import { createRedisTenantRegistry, createInMemoryRedisFake } from "../../supervisor/registry/redis-registry-adapter.js";
import { tenantConfig } from "../../supervisor/registry/tenant-registry.js";
import { markSecretsRef } from "../../domain/tenant.js";
import { resolvingTokenStore, teamToken } from "../fixtures/team-token.js";
import { tid } from "../fixtures/tenant-id.js";
import { KEY, aliveRedis, baseConfig, silentLog, noTeamsBot } from "../fixtures/supervisor-world.js";

const makeTenant = (id: string, team = `${id}-team`): Tenant => {
  return markTenant(tid(id), markTeam(team));
};

// ── Fakes ─────────────────────────────────────────────────────────────────────

const registryViewOf = (tenants: readonly Tenant[]): TenantRegistryView => ({
  tenantForTeam: (team) => tenants.find((t) => t.team === team),
});

// Fake admission port matching the acquire-on-admit / release-on-completion
// contract: a fixed decision plus a no-op release. `admissionAlwaysTracked`
// exposes a release-call counter so tests can prove the supervisor invokes
// release after proxying (and on the worker-down refuse path).
const admissionAlways = (decision: AdmissionDecision): AdmissionPort => ({
  admit: () => ({ decision, release: () => {} }),
});

const admissionCounting = (decision: AdmissionDecision): { port: AdmissionPort; calls: () => number } => {
  let calls = 0;
  return {
    port: { admit: () => { calls += 1; return { decision, release: () => {} }; } },
    calls: () => calls,
  };
};

const admissionAlwaysTracked = (
  decision: AdmissionDecision,
): { port: AdmissionPort; releases: () => number } => {
  let releaseCount = 0;
  // Mirror the real contract: only an `admitted` decision ACQUIRES a slot and so
  // returns a counting release; a refusal returns a genuine no-op (nothing
  // acquired → nothing to free), so its counter never moves.
  const release =
    decision.kind === "admitted" ? () => { releaseCount += 1; } : () => {};
  return {
    port: { admit: () => ({ decision, release }) },
    releases: () => releaseCount,
  };
};

const lifecycleLive = (udsPath: string): WorkerLifecyclePort => fakeWorkerLifecycle({
  ensureWorker: async () => ok({ udsPath }),
  liveWorkerCount: () => 1,
});

// Records every tenant id passed to `ensureWorker`, while delegating to a live
// lifecycle (always-ok spawn) so the admitted path still proxies. Lets a test
// prove the supervisor does NOT cold-spawn a worker on a refused admission
// (no spawn storm during a Redis outage where admission fails closed).
const lifecycleRecording = (
  udsPath: string,
): { port: WorkerLifecyclePort; ensureCalls: () => readonly TenantId[] } => {
  const base = lifecycleLive(udsPath);
  const calls: TenantId[] = [];
  return {
    port: {
      ...base,
      ensureWorker: async (t) => {
        calls.push(t);
        return base.ensureWorker(t);
      },
    },
    ensureCalls: () => calls,
  };
};

const lifecycleDown = fakeWorkerLifecycle({
  ensureWorker: async (t) => err(workerUnavailable(t)),
});

/** Auth whose store resolves `token` to acme's team, as every acme request below presents it. */
const acmeAuth = (token: string): AuthDeps => ({
  adminToken: "admin-secret",
  tokenStore: resolvingTokenStore({ [token]: { team: "acme-team", label: "acme" } }),
  logger: silentLog,
});

const buildDeps = (over: Partial<SupervisorDeps>): SupervisorDeps => ({
  config: baseConfig,
  redis: aliveRedis,
  auth: { adminToken: "admin-secret", tokenStore: resolvingTokenStore({}), logger: silentLog } satisfies AuthDeps,
  registryView: registryViewOf([]),
  authenticateTeamsBot: noTeamsBot,
  admission: admissionAlways({ kind: "admitted" }),
  lifecycle: lifecycleDown,
  transport: async () => ok(new Response("unused", { status: 200 })),
  logger: silentLog,
  ...over,
});

// ── authenticateIdentity (framework-agnostic, reuses auth primitives) ──────────

describe("authenticateIdentity", () => {
  const auth: AuthDeps = {
    adminToken: "admin-secret",
    tokenStore: resolvingTokenStore({}),
    logger: silentLog,
  };

  it("admin token → admin identity", async () => {
    const r = await authenticateIdentity(auth, "Bearer admin-secret");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.kind).toBe("admin");
  });

  it("missing header → unauthorized (401)", async () => {
    const r = await authenticateIdentity(auth, undefined);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("unauthorized");
  });

  it("unknown team token → unauthorized (401), never falls through to a tenant", async () => {
    const r = await authenticateIdentity(auth, `Bearer ${teamToken("unknowntoken")}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("unauthorized");
  });

  it("a bearer without the team-token shape → unauthorized (401) without a token-store lookup (ADR-0113)", async () => {
    const looked: string[] = [];
    const counting = { ...resolvingTokenStore({}), resolve: async (token: string) => { looked.push(token); return ok(null); } };
    for (const bearer of ["not-a-team-token-but-long-enough-to-look-like-one-0000", "fug_short", "FUG_" + "0".repeat(60)]) {
      const r = await authenticateIdentity({ ...auth, tokenStore: counting }, `Bearer ${bearer}`);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.kind).toBe("unauthorized");
    }
    expect(looked).toEqual([]);
  });
});

// ── authenticateIdentity — JWT (user) path + team-store unavailability ─────────

describe("authenticateIdentity — JWT user path (FR-306) + auth-infra failures", () => {
  // A JWT-SHAPED token: three non-empty base64url segments. Content is irrelevant
  // (the injected verifier is authoritative); only the SHAPE selects the path.
  const JWT = "aaa.bbb.ccc";
  const ENTRA_OID = "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
  const ENTRA_TID = "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9";

  const baseClaims = (over: Partial<RealmJwtClaims> = {}): SignatureVerifiedClaims =>
    markSignatureVerified({
      iss: "https://issuer.example/realms/fugue",
      aud: "fugue-host",
      exp: 9_999_999_999,
      sub: "user-1",
      azp: "client-1",
      teams: [markTeam("acme-team")],
      entra_oid: ENTRA_OID,
      entra_tid: ENTRA_TID,
      ...over,
    });

  const realmJwtOf = (over: Partial<RealmJwtDeps>): RealmJwtDeps => ({
    verify: async () => ok(baseClaims()),
    expectedIss: "https://issuer.example/realms/fugue",
    expectedAud: "fugue-host",
    authorizeUserRun: () => true,
    ...over,
  });

  const authWith = (realmJwt: RealmJwtDeps): AuthDeps => ({
    adminToken: "admin-secret",
    tokenStore: resolvingTokenStore({}),
    realmJwt,
    logger: silentLog,
    now: () => 1_000, // seconds — well before exp
  });

  it("verifier REJECTS (invalid signature) → 401, never falls through to team path", async () => {
    const auth = authWith(realmJwtOf({ verify: async () => err({ kind: "invalid", reason: "bad sig" }) }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("unauthorized");
  });

  // A verifier outage is no Redis fault: labelling it one would trip Redis alerting.
  it("verifier THROWS (JWKS outage) → 503 auth-service-unavailable, NOT 401 and NOT redis-unavailable", async () => {
    const auth = authWith(realmJwtOf({ verify: async () => { throw new Error("jwks fetch failed"); } }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r).toEqual(err({ kind: "auth-service-unavailable", operation: "jwt-verify" }));
    if (!r.ok) expect(httpStatusFor(r.error)).toBe(503);
  });

  it("verifier UNAVAILABLE result → 503 auth-service-unavailable, NOT 401 and NOT redis-unavailable", async () => {
    const auth = authWith(realmJwtOf({ verify: async () => err({ kind: "unavailable", reason: "jwks 503" }) }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r).toEqual(err({ kind: "auth-service-unavailable", operation: "jwt-verify" }));
    if (!r.ok) expect(httpStatusFor(r.error)).toBe(503);
  });

  it("claim validation FAILS (wrong audience) → 401", async () => {
    const auth = authWith(realmJwtOf({ verify: async () => ok(baseClaims({ aud: "some-other-host" })) }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("unauthorized");
  });

  it("verified + valid claims → user identity carrying sub/azp and the realm Entra principal", async () => {
    const auth = authWith(realmJwtOf({}));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.kind === "user") {
      expect<string>(r.value.sub).toBe("user-1");
      expect(r.value.azp).toBe("client-1");
      expect<unknown>(r.value.entra).toEqual({ oid: ENTRA_OID, tid: ENTRA_TID });
    } else {
      throw new Error("expected user identity");
    }
  });

  it("the user identity's canRunDag judges the authenticated principal through the wired policy", async () => {
    const judged: string[] = [];
    const auth = authWith(realmJwtOf({
      authorizeUserRun: (user, team) => {
        judged.push(`${user.sub}:${user.entra.oid}:${team}`);
        return user.teams.includes(team);
      },
    }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    if (!r.ok || r.value.kind !== "user") throw new Error("expected user identity");
    expect(r.value.canRunDag(markTeam("acme-team"))).toBe(true);
    expect(r.value.canRunDag(markTeam("other-team"))).toBe(false);
    expect(judged).toEqual([`user-1:${ENTRA_OID}:acme-team`, `user-1:${ENTRA_OID}:other-team`]);
  });

  it.each(["entra_oid", "entra_tid"] as const)("FR-009: a realm JWT without %s → 401 unauthorized naming the claim", async (claim) => {
    const { [claim]: _omitted, ...rest } = baseClaims();
    const auth = authWith(realmJwtOf({ verify: async () => ok(rest as unknown as SignatureVerifiedClaims) }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r).toEqual({
      ok: false,
      error: { kind: "unauthorized", reason: `Realm token lacks a valid Entra principal: ${claim}` },
    });
  });

  it.each([
    ["entra_oid", "not-a-guid"],
    ["entra_tid", "contoso"],
  ] as const)("FR-009: a realm JWT whose %s is not a GUID (%j) → 401 naming it, never a user", async (claim, value) => {
    const auth = authWith(realmJwtOf({ verify: async () => ok(baseClaims({ [claim]: value })) }));
    const r = await authenticateIdentity(auth, `Bearer ${JWT}`);
    expect(r).toEqual({
      ok: false,
      error: { kind: "unauthorized", reason: `Realm token lacks a valid Entra principal: ${claim}` },
    });
  });

  it("team-store UNAVAILABLE → 503 (redis-unavailable), NOT 401", async () => {
    // A `fug_`-shaped token takes the team path; a store outage must NOT 401.
    const unavailableStore: TokenStorePort = {
      resolve: async () => err({ kind: "redis-unavailable", operation: "token-resolve" }),
      store: async () => ok(undefined),
      listTeams: async () => ok([]),
      revoke: async () => ok(undefined),
    };
    const auth: AuthDeps = { adminToken: "admin-secret", tokenStore: unavailableStore, logger: silentLog };
    const r = await authenticateIdentity(auth, `Bearer ${teamToken("sometoken")}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("redis-unavailable");
  });
});

// ── Pure health/readiness response builders (full HostState ADT coverage) ──────

describe("buildLivenessResponse / buildReadinessResponse (pure, all phases)", () => {
  const unwrap = <T,>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
    if (!r.ok) throw new Error(`transition failed: ${JSON.stringify(r.error)}`);
    return r.value;
  };
  // Build one representative of every reachable phase via the pure transitions.
  const bootingState: HostState = booting(0);
  const ready = unwrap(bootComplete(bootingState, emptyRegistry(), gitSha("test"), 1));
  const degraded = unwrap(redisDied(ready, 2)); // ready → degraded (redis-disconnected)
  const syncing = unwrap(syncStarted(ready, 3)); // ready → syncing
  const draining = unwrap(beginDrain(ready, 0, 4)); // ready → draining
  const stopped = unwrap(drainComplete(draining)); // draining → stopped

  it("/health is ALWAYS 200 (liveness): degraded reports status:degraded, every other phase status:ok", async () => {
    // degraded must still be 200 — a Redis outage ALERTS via the body, it must NOT
    // trigger a restart (the restart-storm the design avoids).
    const degradedRes = buildLivenessResponse(degraded);
    expect(degradedRes.status).toBe(200);
    expect(await degradedRes.json()).toEqual({ status: "degraded", failedAuditWrites: 0 });

    for (const s of [ready, syncing, bootingState, draining, stopped]) {
      const res = buildLivenessResponse(s);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok", failedAuditWrites: 0 });
    }
  });

  it("/health reports refused audit writes and degrades when the count is above zero", async () => {
    for (const s of [ready, degraded]) {
      const res = buildLivenessResponse(s, 2);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "degraded", failedAuditWrites: 2 });
    }
  });

  it("/readiness gates traffic: 200 when canServeRequests (ready/degraded/syncing), 503 otherwise (booting/draining/stopped)", async () => {
    for (const s of [ready, degraded, syncing]) {
      const res = buildReadinessResponse(s);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ready: boolean }).ready).toBe(true);
    }
    // The operationally critical negative branch: an unready pod is kept OUT of the LB.
    for (const s of [bootingState, draining, stopped]) {
      const res = buildReadinessResponse(s);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { ready: boolean; phase: string };
      expect(body.ready).toBe(false);
      expect(body.phase).toBe(s.phase);
    }
  });
});

// ── End-to-end pipeline via createSupervisor().handle ──────────────────────────

describe("createSupervisor — injected clock stamps lifecycle transitions", () => {
  it("stamps the boot→ready transition from the injected clock, never Date.now", async () => {
    // A fixed, recognizable instant the wall clock could never coincidentally
    // produce — proves the ready state's timestamp came from the injected port.
    const FIXED = 424242;
    const sup = await createSupervisor(buildDeps({ clock: () => FIXED }));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    const state = sup.value.getState();
    expect(state.phase).toBe("ready");
    if (state.phase !== "ready") return;
    expect(state.lastSyncAt).toBe(FIXED);
    await sup.value.shutdown();
  });

  it("stamps the ready→draining transition (shutdown beginDrain) from the injected clock, never Date.now", async () => {
    // Capture the state MID-shutdown: beginDrain stamps `drainStartedAt` before
    // `onShutdown` runs, so the injected `onShutdown` seam observes the draining
    // phase. Proves the supervisor passes its injected clock — not Date.now — to
    // beginDrain (the transition is otherwise transient: draining → stopped).
    const FIXED = 515151;
    let supRef: Awaited<ReturnType<typeof createSupervisor>> | undefined;
    let drainingSnapshot: HostState | undefined;
    const sup = await createSupervisor(
      buildDeps({
        clock: () => FIXED,
        onShutdown: async () => {
          if (supRef?.ok) drainingSnapshot = supRef.value.getState();
        },
      }),
    );
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    supRef = sup;
    await sup.value.shutdown();
    expect(drainingSnapshot?.phase).toBe("draining");
    if (drainingSnapshot?.phase !== "draining") return;
    expect(drainingSnapshot.drainStartedAt).toBe(FIXED);
  });

  it("stamps the ready→degraded transition (redisDied) from the injected clock, never Date.now", async () => {
    // A dead Redis + a tiny probe interval drives the supervisor's onDead path,
    // which calls redisDied(state, clock()). With a FIXED clock the degraded
    // `since` is FIXED iff the supervisor used the injected port (Date.now could
    // never coincidentally equal it).
    const FIXED = 626262;
    const deadRedis: RedisConnectivityPort = {
      ping: async () => err({ kind: "redis-unavailable" as const, operation: "probe (test): forced dead" }),
    };
    const fastProbeConfig = { ...baseConfig, REDIS_PROBE_INTERVAL_MS: 5 };
    const sup = await createSupervisor(buildDeps({ clock: () => FIXED, redis: deadRedis, config: fastProbeConfig }));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    try {
      // Poll until the probe trips the degraded transition (bounded — ~1s budget).
      let state = sup.value.getState();
      for (let i = 0; i < 200 && state.phase !== "degraded"; i++) {
        await new Promise((r) => setTimeout(r, 5));
        state = sup.value.getState();
      }
      expect(state.phase).toBe("degraded");
      if (state.phase !== "degraded") return;
      expect(state.since).toBe(FIXED);
    } finally {
      await sup.value.shutdown();
    }
  });
});

describe("createSupervisor — where it listens", () => {
  it("opens its port on the address it is given, and names it", async () => {
    const lines: string[] = [];
    const sup = await createSupervisor(buildDeps({
      config: { ...baseConfig, BIND_ADDRESS: "127.0.0.1" },
      logger: { ...silentLog, info: (msg) => { lines.push(msg); } },
    }));
    if (!sup.ok) throw new Error("supervisor boot failed");
    const port = sup.value.server?.port;
    try {
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      await expect(fetch(`http://127.0.0.2:${port}/health`)).rejects.toThrow();
      expect(lines).toContain(`[supervisor] HTTP listener on address 127.0.0.1, port ${port}`);
    } finally {
      await sup.value.shutdown();
    }
  });
});

describe("createSupervisor — an address that is not this machine's", () => {
  it("does not start, and names the address", async () => {
    // 192.0.2.0/24 is reserved for documentation, so no machine has it.
    const sup = await createSupervisor(buildDeps({ config: { ...baseConfig, BIND_ADDRESS: "192.0.2.1" } }));
    expect(sup).toMatchObject({ ok: false, error: { message: expect.stringContaining("address 192.0.2.1, port") } });
  });
});

describe("createSupervisor — shutdown answers the open requests first", () => {
  const TOKEN = teamToken("acmeopenrequests");

  /** A supervisor on a real port whose worker answers only when the test says so. */
  const withWaitingCaller = async (drainTimeoutMs: number) => {
    const events: string[] = [];
    const warnings: { msg: string; data?: Record<string, unknown> | undefined }[] = [];
    const answer = Promise.withResolvers<Response>();
    const reached = Promise.withResolvers<void>();
    const sup = await createSupervisor(buildDeps({
      config: { ...baseConfig, DRAIN_TIMEOUT_MS: drainTimeoutMs },
      auth: acmeAuth(TOKEN),
      registryView: registryViewOf([makeTenant("acme")]),
      lifecycle: { ...lifecycleLive("/run/fugue/acme.sock"), stopSpawning: () => { events.push("stop-spawning"); } },
      transport: async () => {
        reached.resolve();
        return ok(await answer.promise);
      },
      logger: { ...silentLog, warn: (msg, data) => { warnings.push({ msg, data }); } },
      onShutdown: async () => { events.push("cleanup"); },
    }));
    if (!sup.ok) throw new Error("supervisor boot failed");
    const url = `http://127.0.0.1:${sup.value.server?.port}`;
    const caller = fetch(`${url}/runs/dag1`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{}" });
    await reached.promise;
    return { sup: sup.value, url, caller, events, warnings, workerAnswers: answer.resolve };
  };

  it("a caller waiting for a run gets its answer; cleanup and the end of shutdown wait for it", async () => {
    const { sup, url, caller, events, warnings, workerAnswers } = await withWaitingCaller(5_000);
    const stopped = sup.shutdown().then(() => { events.push("stopped"); });
    await Bun.sleep(50);
    expect(events).toEqual(["stop-spawning"]);
    expect(sup.getState().phase).toBe("draining");
    await expect(fetch(`${url}/health`)).rejects.toThrow(); // no new connection is accepted

    workerAnswers(new Response("x".repeat(500_000), { status: 200 }));
    const answer = await caller;
    expect(answer.status).toBe(200);
    expect((await answer.text()).length).toBe(500_000); // sent in full, although the shutdown had begun
    await stopped;
    expect(events).toEqual(["stop-spawning", "cleanup", "stopped"]);
    expect(sup.getState().phase).toBe("stopped");
    expect(warnings).toEqual([]);
  });

  it("a second signal joins the running shutdown instead of cutting it short", async () => {
    const { sup, caller, events, workerAnswers } = await withWaitingCaller(5_000);
    const first = sup.shutdown();
    let secondDone = false;
    const second = sup.shutdown().then(() => { secondDone = true; });
    await Bun.sleep(50);
    expect(secondDone).toBe(false);
    workerAnswers(new Response("done"));
    expect(await (await caller).text()).toBe("done");
    await Promise.all([first, second]);
    expect(events).toEqual(["stop-spawning", "cleanup"]);
  });

  it("a request that never ends holds the shutdown only for DRAIN_TIMEOUT_MS, and is reported", async () => {
    const { sup, caller, events, warnings } = await withWaitingCaller(100);
    const cut = caller.then(() => "answered", () => "cut");
    const startedAt = performance.now();
    await sup.shutdown();
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(95);
    expect(events).toEqual(["stop-spawning", "cleanup"]);
    expect(warnings).toEqual([{ msg: "[supervisor] drain timeout — closing connections that are still open", data: { openRequests: 1, timeoutMs: 100 } }]);
    expect(await cut).toBe("cut"); // the connection is closed, not left open behind a stopped supervisor
  });
});

describe("createTerminationHandler (SIGTERM/SIGINT) — always terminates", () => {
  it("clean shutdown → exit(0)", async () => {
    const exits: number[] = [];
    const handler = createTerminationHandler({
      shutdown: async () => {},
      logger: { error: () => {} },
      exit: (code) => { exits.push(code); },
    });
    await handler();
    expect(exits).toEqual([0]);
  });

  it("shutdown rejection → logs and exit(1) (never hangs until SIGKILL)", async () => {
    const exits: number[] = [];
    const logged: string[] = [];
    const handler = createTerminationHandler({
      shutdown: async () => { throw new Error("redis disconnect stalled"); },
      logger: { error: (msg) => { logged.push(msg); } },
      exit: (code) => { exits.push(code); },
    });
    await handler();
    expect(exits).toEqual([1]);
    expect(logged.some((m) => m.includes("shutdown failed"))).toBe(true);
  });
});

describe("createSupervisor — unauthenticated health probes (Docker HEALTHCHECK / k8s)", () => {
  it("GET /health returns 200 with NO Authorization header (handled before auth)", async () => {
    const sup = await createSupervisor(buildDeps({}));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    try {
      const res = await sup.value.handle(new Request("http://host/health", { method: "GET" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok", failedAuditWrites: 0 });
    } finally {
      await sup.value.shutdown();
    }
  });

  it("GET /health degrades and reports the wired failedAuditWrites count", async () => {
    const sup = await createSupervisor(buildDeps({ failedAuditWrites: () => 3 }));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    try {
      const res = await sup.value.handle(new Request("http://host/health", { method: "GET" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "degraded", failedAuditWrites: 3 });
    } finally {
      await sup.value.shutdown();
    }
  });

  it("GET /readiness returns 200 when the supervisor can serve", async () => {
    const sup = await createSupervisor(buildDeps({}));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    try {
      const res = await sup.value.handle(new Request("http://host/readiness", { method: "GET" }));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ready: boolean }).ready).toBe(true);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("a non-GET /health is NOT short-circuited (falls through to auth → 401)", async () => {
    const sup = await createSupervisor(buildDeps({}));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    try {
      const res = await sup.value.handle(new Request("http://host/health", { method: "POST", body: "{}" }));
      expect(res.status).toBe(401);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("GET /readiness returns 503 once the supervisor is draining/stopped (kept OUT of the load-balancer)", async () => {
    const sup = await createSupervisor(buildDeps({}));
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    // Drive the REAL shutdown transition (ready → draining → stopped); the handle
    // closure still answers probes off the now-unready state. This exercises the 503
    // branch THROUGH `handle` (not just the pure builder), pinning the status wiring.
    await sup.value.shutdown();
    const res = await sup.value.handle(new Request("http://host/readiness", { method: "GET" }));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { ready: boolean }).ready).toBe(false);
  });
});

// ── Cache-Control: no-store on every answer (#59) ───────────────────────────
//
// The supervisor is the multi-tenant deployment's only inbound listener, so
// every answer it gives, a worker's proxied one included, must stay out of
// shared caches.
describe("createSupervisor — every answer carries Cache-Control: no-store (#59)", () => {
  const token = teamToken("acme");
  /** One request through a freshly booted supervisor whose team token `token` resolves to tenant acme. */
  const answer = async (over: Partial<SupervisorDeps>, request: Request): Promise<Response> => {
    const sup = await createSupervisor(buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([makeTenant("acme")]),
      ...over,
    }));
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      return await sup.value.handle(request);
    } finally {
      await sup.value.shutdown();
    }
  };
  const run = (headers: Record<string, string> = { Authorization: `Bearer ${token}` }) =>
    new Request("http://host/runs/dag1", { method: "POST", headers, body: "{}" });
  const live = lifecycleLive("/run/fugue/acme.sock");

  it.each([
    ["a proxied worker 200", { lifecycle: live, transport: async () => ok(Response.json({ runId: "r1" })) }, run(), 200],
    ["the unauthenticated /health probe", {}, new Request("http://host/health"), 200],
    ["a 401 refusal (no Authorization)", {}, run({}), 401],
    ["a 503 refusal (worker down)", { lifecycle: lifecycleDown }, run(), 503],
    ["a 500 for a throw while proxying", { lifecycle: live, transport: async () => { throw new Error("socket vanished"); } }, run(), 500],
  ] as const satisfies readonly (readonly [string, Partial<SupervisorDeps>, Request, number])[])(
    "%s",
    async (_label, over, request, status) => {
      const res = await answer(over, request);
      expect(res.status).toBe(status);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it("a throw is answered as a generic 500 and its detail goes only to the operator log", async () => {
    const logged: { msg: string; data?: Record<string, unknown> | undefined }[] = [];
    const logger: LogPort = { ...silentLog, error: (msg, data) => { logged.push({ msg, data }); } };
    const res = await answer(
      { logger, lifecycle: live, transport: async () => { throw new Error("socket /run/fugue/acme.sock vanished"); } },
      run(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "An unexpected error occurred" });
    expect(logged).toEqual([
      { msg: "[supervisor] unhandled error answering a request", data: { error: "socket /run/fugue/acme.sock vanished" } },
    ]);
  });

  it("a worker outage answers the generic 503 through discloseHostError, its detail logged, Retry-After kept", async () => {
    const logged: { msg: string; data?: Record<string, unknown> | undefined }[] = [];
    const logger: LogPort = { ...silentLog, error: (msg, data) => { logged.push({ msg, data }); } };
    const res = await answer({ logger, lifecycle: lifecycleDown }, run());
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.json()).toEqual({ error: "An unexpected error occurred" });
    expect(logged).toEqual([
      {
        msg: "[supervisor] request refused with a server fault",
        data: { kind: "worker-unavailable", detail: formatHostError(workerUnavailable(makeTenant("acme").id)) },
      },
    ]);
  });

  it("a refusal below 500 keeps its curated line and logs nothing", async () => {
    const logged: string[] = [];
    const logger: LogPort = { ...silentLog, error: (msg) => { logged.push(msg); } };
    const res = await answer({ logger, admission: admissionAlways({ kind: "over-quota", retryAfterSeconds: 12 }) }, run());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: formatHostError(tenantOverQuota(makeTenant("acme").id, retryAfterSeconds(12))) });
    expect(logged).toEqual([]);
  });
});

describe("createSupervisor — routing + proxy with fakes", () => {
  it("authenticated KNOWN tenant routes + proxies, attaching a verifiable signed header", async () => {
    // team token `teamToken("acme")` → team 'acme-team' → tenant 'acme'
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    let proxiedHeader: string | null = null;
    const transport: UdsTransport = async (sock, req) => {
      expect(sock).toBe("/run/fugue/acme.sock");
      proxiedHeader = req.headers.get(TENANT_HEADER_NAME);
      return ok(new Response(JSON.stringify({ runId: "r1" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    };
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: admissionAlways({ kind: "admitted" }),
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
      transport,
    });
    const sup = await createSupervisor(deps);
    expect(sup.ok).toBe(true);
    if (!sup.ok) return;
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ runId: "r1" });
      expect(proxiedHeader).not.toBeNull();
      // The stamped header verifies under the canonical worker-side verifier as
      // bound to acme with the worker's derived key (proves supervisor↔worker
      // agreement, no drift) — and never under the supervisor's master key (#229).
      expect(verifyTenantHeader(deriveWorkerHmacKey(KEY, tid("acme")), tid("acme"), proxiedHeader!)).toEqual({ kind: "ok" });
      expect(verifyTenantHeader(KEY, tid("acme"), proxiedHeader!)).toEqual({ kind: "bad-signature" });
    } finally {
      await sup.value.shutdown();
    }
  });

  it("unknown identity (unresolvable tenant) → 404 with NO cross-tenant leakage", async () => {
    const token = teamToken("ghost");
    const acme = makeTenant("acme");
    // token resolves to team 'ghost-team' which owns NO registered tenant
    const deps = buildDeps({
      auth: { adminToken: "admin-secret", tokenStore: resolvingTokenStore({ [token]: { team: "ghost-team", label: "ghost" } }), logger: silentLog },
      registryView: registryViewOf([acme]),
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(404);
      const body = await res.text();
      // non-leaking: must not reveal any other tenant's id/existence
      expect(body).not.toContain("acme");
      expect(body).toContain("not found");
    } finally {
      await sup.value.shutdown();
    }
  });

  it("admission unknown (degraded registry, FR-022) → 404 for NEW runs", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      // resolveForNewRun fails closed while degraded → admission 'unknown'
      admission: admissionAlways({ kind: "unknown" }),
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(404); // tenant-unknown, non-leaking
    } finally {
      await sup.value.shutdown();
    }
  });

  it("worker down → 503 for THAT tenant only (contained, named only as own tenant)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: admissionAlways({ kind: "admitted" }),
      lifecycle: lifecycleDown,
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
    } finally {
      await sup.value.shutdown();
    }
  });

  it("defensively refuses (503) if lifecycle returns a NON-owning socket (FR-004)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    let transportCalled = false;
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: admissionAlways({ kind: "admitted" }),
      // lifecycle hands back a DIFFERENT tenant's socket — must be rejected
      lifecycle: lifecycleLive("/run/fugue/victim.sock"),
      transport: async () => { transportCalled = true; return ok(new Response("leak", { status: 200 })); },
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(503);
      expect(transportCalled).toBe(false); // never proxied to the wrong socket
    } finally {
      await sup.value.shutdown();
    }
  });

  it("missing Authorization → 401", async () => {
    const sup = await createSupervisor(buildDeps({}));
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", body: "{}" }));
      expect(res.status).toBe(401);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("over-quota admission → 429 + Retry-After (per-tenant backoff), end-to-end (SC-012)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    let transportCalled = false;
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      // Drive admission with a fake returning over-quota (the per-tenant ceiling
      // is T9/Wave-4; here we prove the routing/error path is reachable + tested).
      admission: admissionAlways({ kind: "over-quota", retryAfterSeconds: 12 }),
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
      transport: async () => { transportCalled = true; return ok(new Response("x", { status: 200 })); },
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("12"); // the per-tenant backoff
      expect(transportCalled).toBe(false); // refused before proxying
    } finally {
      await sup.value.shutdown();
    }
  });

  it("admitted request RELEASES the per-tenant slot after proxying (acquire-on-admit / release-on-completion)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const tracked = admissionAlwaysTracked({ kind: "admitted" });
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: tracked.port,
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
      transport: async () => ok(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })),
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(200);
      // The slot acquired on admit is freed exactly once after the proxy returns.
      expect(tracked.releases()).toBe(1);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("admitted request RELEASES the slot even when the proxy THROWS (finally guarantees release)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const tracked = admissionAlwaysTracked({ kind: "admitted" });
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: tracked.port,
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
      // Transport throws — proxyToWorker rejects — the supervisor's `finally` MUST
      // still release the per-tenant slot so a faulting proxy never leaks a slot.
      transport: async () => { throw new Error("transport blew up"); },
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      // The handler may resolve to a 5xx or reject; either way, release runs.
      await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" })).catch(() => {});
      expect(tracked.releases()).toBe(1);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("admitted-but-worker-down refuse path RELEASES the acquired slot (no leak on 503)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const tracked = admissionAlwaysTracked({ kind: "admitted" });
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: tracked.port, // admit SUCCEEDS (slot acquired)
      lifecycle: lifecycleDown, // but the worker is unavailable → routing refuses
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(503);
      // The slot acquired on admit MUST be released even though routing refused.
      expect(tracked.releases()).toBe(1);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("REFUSED admit (over-quota) does NOT call release (nothing acquired)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const tracked = admissionAlwaysTracked({ kind: "over-quota", retryAfterSeconds: 7 });
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: tracked.port,
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(429);
      // The over-quota refusal acquired NO slot, so its release is a genuine
      // no-op; the supervisor calling it on the refuse path frees nothing.
      expect(tracked.releases()).toBe(0);
    } finally {
      await sup.value.shutdown();
    }
  });

  // ── REGRESSION: refused admission MUST NOT cold-spawn a worker ────────────────
  // A spawn-on-refuse would, during a Redis outage (resolveForNewRun fails closed
  // to `unknown` for EVERY active tenant), cold-spawn one worker per request — each
  // unable to reach Redis at boot and SIGKILLed — amplifying the fault under the
  // exact condition the box is already stressed. The supervisor must call
  // `ensureWorker` ONLY for an ADMITTED request; a refused admit (unknown /
  // over-quota / unavailable) sets presence=unavailable and lets the pure router
  // produce the refusal WITHOUT spawning.

  it("admission unknown (degraded registry) → 404 WITHOUT cold-spawning a worker (no spawn storm)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const recording = lifecycleRecording("/run/fugue/acme.sock");
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      // resolveForNewRun fails closed while degraded → admission 'unknown'
      admission: admissionAlways({ kind: "unknown" }),
      lifecycle: recording.port,
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(404); // tenant-unknown, non-leaking
      // The pivotal assertion: a refused admit NEVER cold-spawns the worker.
      expect(recording.ensureCalls()).toEqual([]);
    } finally {
      await sup.value.shutdown();
    }
  });

  it("over-quota admission → 429 WITHOUT cold-spawning a worker", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const recording = lifecycleRecording("/run/fugue/acme.sock");
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: admissionAlways({ kind: "over-quota", retryAfterSeconds: 12 }),
      lifecycle: recording.port,
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(429);
      expect(recording.ensureCalls()).toEqual([]); // refused before any spawn
    } finally {
      await sup.value.shutdown();
    }
  });

  it("admission unavailable → refused WITHOUT cold-spawning a worker", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const recording = lifecycleRecording("/run/fugue/acme.sock");
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: admissionAlways({ kind: "unavailable" }),
      lifecycle: recording.port,
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).not.toBe(200); // a refusal, not a proxied success
      expect(recording.ensureCalls()).toEqual([]); // never spawned on refuse
    } finally {
      await sup.value.shutdown();
    }
  });

  it("ADMITTED request DOES cold-spawn the worker exactly once and routes (sanity for the refuse-path guard)", async () => {
    const token = teamToken("acme");
    const tenant = makeTenant("acme");
    const recording = lifecycleRecording("/run/fugue/acme.sock");
    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView: registryViewOf([tenant]),
      admission: admissionAlways({ kind: "admitted" }),
      lifecycle: recording.port,
      transport: async () => ok(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })),
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }));
      expect(res.status).toBe(200);
      // Admitted → ensureWorker invoked exactly once, for THIS tenant only.
      expect(recording.ensureCalls()).toEqual([tenant.id]);
    } finally {
      await sup.value.shutdown();
    }
  });
});

describe("createSupervisor — admission gates only run-starting requests (FR-022/FR-023)", () => {
  const token = teamToken("acme");
  const request = (method: string, path: string, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) =>
    new Request(`http://host${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });

  it("reads, approvals and delegation re-authorization bypass a saturated or degraded admission gate", async () => {
    const decisions: readonly AdmissionDecision[] = [
      { kind: "over-quota", retryAfterSeconds: 12 },
      { kind: "unknown" },
    ];
    for (const decision of decisions) {
      const adm = admissionCounting(decision);
      const proxied: string[] = [];
      const sup = await createSupervisor(buildDeps({
        auth: acmeAuth(token),
        registryView: registryViewOf([makeTenant("acme")]),
        admission: adm.port,
        lifecycle: lifecycleLive("/run/fugue/acme.sock"),
        transport: async (_sock, req) => {
          proxied.push(`${req.method} ${new URL(req.url).pathname}`);
          return ok(Response.json({ ok: true }));
        },
      }));
      if (!sup.ok) throw new Error("supervisor boot failed");
      try {
        for (const [method, path] of [
          ["GET", "/runs/r1"],
          ["GET", "/reviews"],
          ["POST", "/runs/r1/approve"],
          ["POST", "/runs/r1/delegation"],
        ] as const) {
          const res = await sup.value.handle(request(method, path));
          expect([method, path, res.status]).toEqual([method, path, 200]);
        }
        expect(adm.calls()).toBe(0);
        expect(proxied).toEqual([
          "GET /runs/r1",
          "GET /reviews",
          "POST /runs/r1/approve",
          "POST /runs/r1/delegation",
        ]);
        const run = await sup.value.handle(request("POST", "/dags/acme/run"));
        expect(run.status).toBe(decision.kind === "over-quota" ? 429 : 404);
        expect(adm.calls()).toBe(1);
      } finally {
        await sup.value.shutdown();
      }
    }
  });

  it("Teams callbacks bypass the admission gate and use the cached bot→tenant view", async () => {
    const adm = admissionCounting({ kind: "unknown" });
    let proxiedPath = "";
    const sup = await createSupervisor(buildDeps({
      auth: acmeAuth(token),
      authenticateTeamsBot: async () => ok(makeTenant("acme")),
      registryView: registryViewOf([makeTenant("acme")]),
      admission: adm.port,
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
      transport: async (_sock, req) => {
        proxiedPath = new URL(req.url).pathname;
        return ok(Response.json({ ok: true }));
      },
    }));
    if (!sup.ok) throw new Error("supervisor boot failed");
    try {
      const res = await sup.value.handle(new Request("http://host/teams/messages", {
        method: "POST",
        headers: { Authorization: "Bearer bot" },
        body: "{}",
      }));
      expect(res.status).toBe(200);
      expect(proxiedPath).toBe("/teams/messages");
      expect(adm.calls()).toBe(0);
      const run = await sup.value.handle(request("POST", "/dags/acme/run"));
      expect(run.status).toBe(404);
      expect(adm.calls()).toBe(1);
    } finally {
      await sup.value.shutdown();
    }
  });
});

// ── FR-022 — Redis-probe DOWN drives the registry's NEW-run gate closed ─────────

describe("FR-022 — probe→registry degraded gate (real registry + in-memory Redis)", () => {
  it("probe DOWN → NEW run refused (503/404) while in-flight lookup still resolves; recovery re-admits", async () => {
    const token = teamToken("acme");

    // A REAL Redis-backed tenant registry over the in-memory fake, with 'acme'
    // registered + active. This is the registry whose `resolveForNewRun` gate the
    // probe must flip.
    const fake = createInMemoryRedisFake();
    const registry = createRedisTenantRegistry(fake.redis, fake.pubsub, {}, silentLog);
    const acmeId = tenantId("acme");
    if (!acmeId.ok) throw new Error("bad id");
    const cfgR = tenantConfig({
      id: acmeId.value,
      team: markTeam("acme-team"),
      keycloakClientMapping: { realm: "r", clientId: "c", agentClientIdsByDag: {} },
      fsRoot: "/srv/acme",
      dagsRoot: "/dags/acme",
      secretsRef: markSecretsRef("vault://acme/env"),
      admission: { maxConcurrentRuns: 10, maxQueuedRuns: 10 },
      eagerPin: false,
    });
    if (!cfgR.ok) throw new Error("bad cfg");
    await registry.register(cfgR.value, 0);

    const registryView: TenantRegistryView = {
      tenantForTeam: (team) => team === "acme-team" ? markTenant(acmeId.value, markTeam("acme-team")) : undefined,
    };
    // NEW-run admission gate bound to resolveForNewRun (exactly as main-supervisor).
    const admission: AdmissionPort = {
      admit: (t) =>
        registry.resolveForNewRun(t.id).ok
          ? { decision: { kind: "admitted" }, release: () => {} }
          : { decision: { kind: "unknown" }, release: () => {} },
    };

    const deps = buildDeps({
      auth: acmeAuth(token),
      registryView,
      admission,
      lifecycle: lifecycleLive("/run/fugue/acme.sock"),
      transport: async () => ok(new Response(JSON.stringify({ runId: "r1" }), { status: 200, headers: { "Content-Type": "application/json" } })),
      // Wire the probe edge → registry gate (FR-022), exactly as main-supervisor.
      onRedisProbeEdge: (dead) => registry.markRedisDegraded(dead),
    });
    const sup = await createSupervisor(deps);
    if (!sup.ok) throw new Error("supervisor boot failed");
    const mkReq = () => new Request("http://host/runs/dag1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" });
    try {
      // Healthy: a NEW run is admitted + proxied (200).
      expect((await sup.value.handle(mkReq())).status).toBe(200);

      // Probe observes Redis DOWN → gate closes.
      deps.onRedisProbeEdge!(true);
      const downRes = await sup.value.handle(mkReq());
      expect(downRes.status).toBe(404); // tenant-unknown (fail-closed, non-leaking)
      // In-flight / status path (lookup, NOT resolveForNewRun) is unaffected (FR-023).
      expect(registry.lookup(acmeId.value).ok).toBe(true);
      // canServeRequests is intentionally NOT widened to block while degraded.

      // Probe sees Redis back → gate re-opens, NEW runs admitted again.
      deps.onRedisProbeEdge!(false);
      expect((await sup.value.handle(mkReq())).status).toBe(200);
    } finally {
      await sup.value.shutdown();
    }
  });
});

// ── FR-005: supervisor holds NO tenant secret ──────────────────────────────────

describe("FR-005 — supervisor deps carry no tenant-secret channel", () => {
  it("SupervisorDeps exposes only auth/registry/admission/lifecycle/routing — no secret value", () => {
    const deps = buildDeps({});
    // The registry view returns a Tenant (id + team) — no secret field.
    const t = deps.registryView.tenantForTeam(markTeam("acme-team"));
    expect(t).toBeUndefined(); // empty registry in base deps
    // Structural witness: assertNoTenantSecrets is a no-op (the guarantee is in
    // the shape). The deps' own-enumerable keys never include a secret channel.
    expect(() => assertNoTenantSecrets(deps)).not.toThrow();
    const keys = Object.keys(deps);
    expect(keys).not.toContain("secrets");
    expect(keys).not.toContain("secretsSource");
    expect(keys).not.toContain("tenantSecrets");
    // The HMAC key on config is the INTERNAL key, not a tenant secret.
    expect(deps.config.FUGUE_SUPERVISOR_HMAC_KEY).toBe(KEY);
  });
});

// ── presenceFromEnsure mapping ─────────────────────────────────────────────────

describe("presenceFromEnsure", () => {
  it("ok(EnsuredWorker) → live with its udsPath; err → unavailable", () => {
    expect(presenceFromEnsure(ok({ udsPath: "/run/fugue/acme.sock" }))).toEqual({ kind: "live", socketPath: "/run/fugue/acme.sock" });
    expect(presenceFromEnsure(err(workerUnavailable("acme" as TenantId)))).toEqual({ kind: "unavailable" });
  });
});
