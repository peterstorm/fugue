/**
 * Multi-tenant signed-in users (ADR-0124 amendment, #239): a user's tenant is
 * the run's owner for `/runs/:runId…`, else a unique frontend client id, else a
 * unique matching team. The review page document is served before auth.
 */

import { describe, expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { AuthDeps, SupervisorDeps } from "../../supervisor/supervisor.js";
import { createSupervisor } from "../../supervisor/supervisor.js";
import type { Tenant, TenantRegistryView } from "../../domain/tenant.js";
import { markTenant } from "../../domain/tenant.js";
import { markSignatureVerified, markTeam } from "../../domain/auth.js";
import type { SignatureVerifiedClaims } from "../../domain/auth.js";
import type { RealmJwtDeps } from "../../domain/jwt-validation.js";
import { TENANT_HEADER_NAME, deriveWorkerHmacKey, verifyTenantHeader } from "../../domain/tenant-header.js";
import type { UdsTransport } from "../../supervisor/uds-proxy.js";
import { fakeWorkerLifecycle } from "../fixtures/worker-lifecycle-fake.js";
import { resolvingTokenStore } from "../fixtures/team-token.js";
import { tid } from "../fixtures/tenant-id.js";
import { KEY, aliveRedis, baseConfig, noTeamsBot, silentLog } from "../fixtures/supervisor-world.js";

const JWT = "aaa.bbb.ccc";
const ENTRA_OID = "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const ENTRA_TID = "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9";

const acme = markTenant(tid("acme"), markTeam("acme-team"));
const beta = markTenant(tid("beta"), markTeam("beta-team"));

const registryView = (): TenantRegistryView => ({
  tenantForTeam: (team) => [acme, beta].find((t) => t.team === team),
  tenants: () => [acme, beta],
  tenantForClientId: (clientId) => (clientId === "frontend-beta" ? beta : undefined),
});

const userAuth = (teams: readonly string[], azp = "shared-frontend"): AuthDeps => {
  const claims: SignatureVerifiedClaims = markSignatureVerified({
    iss: "https://issuer.example/realms/fugue",
    aud: "fugue-host",
    exp: 9_999_999_999,
    sub: "user-1",
    azp,
    teams: teams.map(markTeam),
    entra_oid: ENTRA_OID,
    entra_tid: ENTRA_TID,
  });
  const realmJwt: RealmJwtDeps = {
    verify: async () => ok(claims),
    expectedIss: "https://issuer.example/realms/fugue",
    expectedAud: "fugue-host",
    authorizeUserRun: (user, team) => user.teams.includes(team),
  };
  return {
    adminToken: "admin-secret",
    tokenStore: resolvingTokenStore({}),
    realmJwt,
    logger: silentLog,
    now: () => 1_000,
  };
};

const liveWorker = (tenant: Tenant) =>
  fakeWorkerLifecycle({
    ensureWorker: async () => ok({ udsPath: `/run/fugue/${tenant.id}.sock` }),
    liveWorkerCount: () => 1,
  });

interface Proxied {
  readonly socketPath: string;
  readonly tenantHeader: string | null;
}

const recordingTransport = (proxied: Proxied[]): UdsTransport => async (socketPath, req) => {
  proxied.push({ socketPath, tenantHeader: req.headers.get(TENANT_HEADER_NAME) });
  return ok(Response.json({ ok: true }));
};

const depsOf = (over: Partial<SupervisorDeps>): SupervisorDeps => ({
  config: baseConfig,
  redis: aliveRedis,
  auth: userAuth(["acme-team", "beta-team"]),
  registryView: registryView(),
  authenticateTeamsBot: noTeamsBot,
  admission: { admit: () => ({ decision: { kind: "admitted" }, release: () => {} }) },
  lifecycle: liveWorker(beta),
  transport: async () => ok(Response.json({ ok: true })),
  logger: silentLog,
  ...over,
});

const withSupervisor = async (deps: SupervisorDeps, test: (handle: (req: Request) => Promise<Response>) => Promise<void>) => {
  const sup = await createSupervisor(deps);
  if (!sup.ok) throw new Error("supervisor boot failed");
  try {
    await test(sup.value.handle);
  } finally {
    await sup.value.shutdown();
  }
};

describe("multi-tenant signed-in user routing", () => {
  it("routes a multi-team user's /runs/:runId request to the run's owning tenant", async () => {
    const proxied: Proxied[] = [];
    await withSupervisor(
      depsOf({
        runTenant: { tenantOfRun: async (id) => ok(id === "r1" ? beta : undefined) },
        transport: recordingTransport(proxied),
      }),
      async (handle) => {
        const res = await handle(new Request("http://host/runs/r1/review", { headers: { Authorization: `Bearer ${JWT}` } }));
        expect(res.status).toBe(200);
        expect(proxied).toHaveLength(1);
        expect(proxied[0]?.socketPath).toBe("/run/fugue/beta.sock");
        expect(verifyTenantHeader(deriveWorkerHmacKey(KEY, beta.id), beta.id, proxied[0]?.tenantHeader ?? "")).toEqual({ kind: "ok" });
      },
    );
  });

  it("answers tenant-unknown for a run no active tenant owns, without proxying", async () => {
    const proxied: Proxied[] = [];
    await withSupervisor(
      depsOf({
        runTenant: { tenantOfRun: async () => ok(undefined) },
        transport: recordingTransport(proxied),
      }),
      async (handle) => {
        const res = await handle(new Request("http://host/runs/missing/review", { headers: { Authorization: `Bearer ${JWT}` } }));
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain("beta");
        expect(proxied).toEqual([]);
      },
    );
  });

  it("routes a multi-team user by a unique tenant frontend client id on non-run routes", async () => {
    const proxied: Proxied[] = [];
    await withSupervisor(
      depsOf({
        auth: userAuth(["acme-team", "beta-team"], "frontend-beta"),
        lifecycle: liveWorker(beta),
        transport: recordingTransport(proxied),
      }),
      async (handle) => {
        const res = await handle(new Request("http://host/dags", { headers: { Authorization: `Bearer ${JWT}` } }));
        expect(res.status).toBe(200);
        expect(proxied[0]?.socketPath).toBe("/run/fugue/beta.sock");
      },
    );
  });

  it("serves the review page before authentication and without a tenant", async () => {
    const proxied: Proxied[] = [];
    const page = { html: "<!doctype html><title>Review</title>", headers: { "Content-Type": "text/html; charset=utf-8" } };
    await withSupervisor(
      depsOf({
        auth: { adminToken: "admin-secret", tokenStore: resolvingTokenStore({}), logger: silentLog },
        reviewPage: page,
        transport: recordingTransport(proxied),
      }),
      async (handle) => {
        const res = await handle(new Request("http://host/review?run=r1"));
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("<title>Review</title>");
        expect(proxied).toEqual([]);
      },
    );
  });
});
