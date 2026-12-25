/**
 * Tests for bearer token auth middleware — team-scoped.
 *
 * Covers:
 * - Missing/malformed Authorization header → 401
 * - Admin token → sets admin identity
 * - Valid team token → resolves from store, sets team identity
 * - Invalid/unknown token → 401
 * - Health routes unaffected (router-level concern)
 * - WWW-Authenticate headers on 401s
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { ok, err } from "@fuguejs/framework";
import { createAuthMiddleware } from "../../http/middleware/auth.js";
import { isJwtShape } from "../../http/auth-resolution.js";
import type { AuthMiddlewareDeps, VerifyRealmJwt } from "../../http/middleware/auth.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { formatToken, isTeamTokenShape, type TeamTokenShaped } from "../../domain/auth.js";
import type { RealmJwtClaims } from "../../domain/auth.js";
import { markSignatureVerified } from "../../domain/auth.js";
import type { AuthEnv } from "../../http/middleware/auth.js";
import type { TokenStorePort } from "../../ports.js";
import { markTeam } from "../../domain/auth.js";
import type { TokenGrant } from "../../domain/auth.js";

// ── Test Fixtures ──────────────────────────────────────────────────────────

const ADMIN_TOKEN = "admin-secret-token-long-enough";

const createDeps = (
  seed: Array<{ team: string; token: TeamTokenShaped; grant: TokenGrant }> = [],
): AuthMiddlewareDeps => ({
  adminToken: ADMIN_TOKEN,
  tokenStore: createInMemoryTokenStore(seed),
});

const createApp = (deps: AuthMiddlewareDeps) => {
  const app = new Hono<AuthEnv>();
  app.use("*", createAuthMiddleware(deps));
  app.get("/protected", (c) => {
    const identity = c.get("authIdentity");
    return c.json({ ok: true, identity });
  });
  return app;
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe("auth middleware", () => {
  describe("missing/malformed header", () => {
    it("rejects with 401 when no Authorization header", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected");
      expect(res.status).toBe(401);

      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe("unauthorized");
      expect(body.message).toContain("Missing");
    });

    it("includes WWW-Authenticate header on missing auth", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected");
      expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    });

    it("rejects with 401 when wrong scheme (Basic)", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: `Basic ${btoa("user:pass")}` },
      });
      expect(res.status).toBe(401);

      const body = await res.json();
      expect(body.error).toBe("unauthorized");
      expect(body.message).toContain("Bearer scheme");
    });

    it("rejects empty bearer value", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: "Bearer " },
      });
      expect(res.status).toBe(401);
    });
  });

  describe("admin token", () => {
    it("accepts admin token and sets admin identity", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.identity).toEqual({ kind: "admin" });
    });

    it("rejects token that is close to admin token but not exact", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}x` },
      });
      expect(res.status).toBe(401);
    });
  });

  describe("team token", () => {
    it("refuses a bearer without the team-token shape with 401, without a token-store lookup (ADR-0113)", async () => {
      const looked: string[] = [];
      const counting: TokenStorePort = { ...createInMemoryTokenStore(), resolve: async (token) => { looked.push(token); return ok(null); } };
      const app = createApp({ adminToken: ADMIN_TOKEN, tokenStore: counting });
      for (const bearer of ["not-a-team-token-but-long-enough-to-look-like-one-0000", "fug_short", "FUG_" + "0".repeat(60)]) {
        const res = await app.request("/protected", { headers: { Authorization: `Bearer ${bearer}` } });
        expect(res.status).toBe(401);
      }
      expect(looked).toEqual([]);
    });

    it("resolves valid team token and sets team identity", async () => {
      const rawToken = formatToken(crypto.getRandomValues(new Uint8Array(32)));
      const grant = { team: markTeam("team-a"), label: "Team A", createdAt: 1000 };

      const deps = createDeps([{ team: "team-a", token: rawToken, grant }]);
      const app = createApp(deps);

      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${rawToken}` },
      });
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.identity).toEqual({ kind: "team", team: "team-a", label: "Team A" });
    });

    it("rejects unknown token with 401", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: "Bearer fug_unknown-token-that-does-not-exist-in-store" },
      });
      expect(res.status).toBe(401);

      const body = await res.json();
      expect(body.error).toBe("unauthorized");
      expect(body.message).toContain("Invalid");
    });

    it("includes WWW-Authenticate with error on invalid team token", async () => {
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: "Bearer fug_invalid-token-not-in-store-at-all!" },
      });
      expect(res.headers.get("WWW-Authenticate")).toContain("invalid_token");
    });
  });

  describe("fail-closed on infrastructure failure", () => {
    // A well-formed, non-admin bearer token that reaches Path 2 (hash → store lookup).
    const teamToken = "fug_well-formed-team-token-not-the-admin-secret";

    const buildApp = (
      tokenStore: TokenStorePort,
      logger?: AuthMiddlewareDeps["logger"],
    ) => {
      const app = new Hono<AuthEnv>();
      app.use("*", createAuthMiddleware({ adminToken: ADMIN_TOKEN, tokenStore, logger }));
      // If this handler ever runs, the request fell THROUGH the failing middleware — a bug.
      app.get("/protected", (c) => c.json({ ok: true, reached: true }));
      return app;
    };

    it("returns 503 (not 401, not fall-through) when the token store reports an err", async () => {
      const failingStore: TokenStorePort = {
        resolve: async () => err({ kind: "redis-unavailable", operation: "resolve" }),
        store: async () => err({ kind: "redis-unavailable", operation: "store" }),
        listTeams: async () => err({ kind: "redis-unavailable", operation: "listTeams" }),
        revoke: async () => err({ kind: "redis-unavailable", operation: "revoke" }),
      };
      const res = await buildApp(failingStore).request("/protected", {
        headers: { Authorization: `Bearer ${teamToken}` },
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toBe("auth-service-unavailable");
      // The protected handler must NOT have run — fail closed, never through.
      expect(body.reached).toBeUndefined();
    });

    it("returns 503 and logs server-side when token resolution throws unexpectedly", async () => {
      const loggedErrors: string[] = [];
      const throwingStore: TokenStorePort = {
        resolve: async () => { throw new Error("redis socket exploded"); },
        store: async () => err({ kind: "redis-unavailable", operation: "store" }),
        listTeams: async () => err({ kind: "redis-unavailable", operation: "listTeams" }),
        revoke: async () => err({ kind: "redis-unavailable", operation: "revoke" }),
      };
      const res = await buildApp(throwingStore, {
        info: () => {},
        warn: () => {},
        error: (msg) => { loggedErrors.push(msg); },
      }).request("/protected", {
        headers: { Authorization: `Bearer ${teamToken}` },
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe("auth-service-unavailable");
      expect(body.reached).toBeUndefined();
      // The unexpected error is logged server-side for diagnostics (never leaked to the client).
      expect(loggedErrors.some((m) => m.includes("Token resolution failed"))).toBe(true);
      expect(body.message).not.toContain("socket exploded");
    });
  });

  describe("fugue-platform JWT (user) path", () => {
    // A structurally-valid JWT compact serialization: three non-empty base64url
    // segments. The bytes are irrelevant — the FAKE verifier decides the outcome,
    // never real crypto/JWKS. This keeps the test hermetic.
    const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJl";
    const EXPECTED_ISS = "https://kc.example.com/realms/fugue-platform";
    const EXPECTED_AUD = "fugue-host";
    const NOW_SECONDS = 1_700_000_000;

    const ENTRA_OID = "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
    const ENTRA_TID = "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9";

    const validClaims: RealmJwtClaims = {
      iss: EXPECTED_ISS,
      aud: EXPECTED_AUD,
      exp: NOW_SECONDS + 300,
      sub: "user-123",
      azp: "fugue-frontend",
      teams: [markTeam("team-a")],
      entra_oid: ENTRA_OID,
      entra_tid: ENTRA_TID,
    };

    const jwtDeps = (
      verify: VerifyRealmJwt,
      over: Partial<AuthMiddlewareDeps> = {},
    ): AuthMiddlewareDeps => ({
      adminToken: ADMIN_TOKEN,
      tokenStore: createInMemoryTokenStore([]),
      realmJwt: { verify, expectedIss: EXPECTED_ISS, expectedAud: EXPECTED_AUD, authorizeUserRun: () => true },
      now: () => NOW_SECONDS,
      ...over,
    });

    it("FR-004: accepts a valid fugue-platform JWT and sets a user identity that retains no copy of the bearer", async () => {
      const verify: VerifyRealmJwt = async () => ok(markSignatureVerified(validClaims));
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      // `canRunDag` is a function (dropped by JSON); the identity carries the
      // initiator's `sub`/`azp` and realm Entra principal as attribution and
      // nothing else: the verified bearer is not retained for any run (FR-004).
      expect(Object.keys(body.identity).sort()).toEqual(["azp", "entra", "kind", "sub"]);
      expect(body.identity).toEqual({
        kind: "user",
        sub: "user-123",
        azp: "fugue-frontend",
        entra: { oid: ENTRA_OID, tid: ENTRA_TID },
      });
      expect(JSON.stringify(body.identity)).not.toContain(FAKE_JWT);
    });

    it("FR-020: the user identity carries the realm Entra principal, canonical lowercase", async () => {
      const upper = { ...validClaims, entra_oid: ENTRA_OID.toUpperCase(), entra_tid: ENTRA_TID.toUpperCase() };
      const verify: VerifyRealmJwt = async () => ok(markSignatureVerified(upper));
      const res = await createApp(jwtDeps(verify)).request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).identity.entra).toEqual({ oid: ENTRA_OID, tid: ENTRA_TID });
    });

    it.each(["entra_oid", "entra_tid"] as const)("FR-009: a realm JWT without %s is a 401 naming the claim, never a user without a principal", async (claim) => {
      const { [claim]: _omitted, ...rest } = validClaims;
      const logged: string[] = [];
      const verify: VerifyRealmJwt = async () => ok(markSignatureVerified(rest as unknown as RealmJwtClaims));
      const app = createApp(jwtDeps(verify, {
        logger: { info: () => {}, error: () => {}, warn: (msg, meta) => { logged.push(`${msg} ${JSON.stringify(meta)}`); } },
      }));
      const res = await app.request("/protected", { headers: { Authorization: `Bearer ${FAKE_JWT}` } });
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain("invalid_token");
      const body = await res.json();
      expect(body.error).toBe("unauthorized");
      expect(body.message).toBe(`Realm token lacks a valid Entra principal: ${claim}`);
      expect(body.identity).toBeUndefined();
      expect(logged.some((line) => line.includes(`Entra principal: ${claim}`))).toBe(true);
    });

    it("FR-009: a realm JWT with neither claim names both", async () => {
      const { entra_oid: _oid, entra_tid: _tid, ...bare } = validClaims;
      const neither = await createApp(jwtDeps(async () => ok(markSignatureVerified(bare as unknown as RealmJwtClaims))))
        .request("/protected", { headers: { Authorization: `Bearer ${FAKE_JWT}` } });
      expect(neither.status).toBe(401);
      expect((await neither.json()).message).toBe("Realm token lacks a valid Entra principal: entra_oid, entra_tid");
    });

    // Each Entra claim goes through the same GUID parse: a malformed value in
    // either one is a 401 naming only that claim, never its value.
    const MALFORMED_GUIDS = [
      ["not a GUID", "not-a-guid"],
      ["braced", `{${ENTRA_OID.toUpperCase()}}`],
      ["one hex digit short", ENTRA_OID.slice(0, -1)],
      ["one hex digit long", `${ENTRA_OID}0`],
    ] as const;
    it.each((["entra_oid", "entra_tid"] as const).flatMap((claim) => MALFORMED_GUIDS.map(([shape, value]) => [claim, shape, value] as const)))(
      "FR-009: a realm JWT whose %s is malformed (%s) is a 401 naming only that claim",
      async (claim, _shape, value) => {
        const verify: VerifyRealmJwt = async () => ok(markSignatureVerified({ ...validClaims, [claim]: value }));
        const res = await createApp(jwtDeps(verify)).request("/protected", { headers: { Authorization: `Bearer ${FAKE_JWT}` } });
        expect(res.status).toBe(401);
        expect(res.headers.get("WWW-Authenticate")).toContain("invalid_token");
        const body = await res.json();
        expect(body.error).toBe("unauthorized");
        expect(body.message).toBe(`Realm token lacks a valid Entra principal: ${claim}`);
        expect(body.identity).toBeUndefined();
        expect(JSON.stringify(body)).not.toContain(value);
      },
    );

    it("keeps every other claim refusal generic (no claim name or value reaches the client)", async () => {
      const verify: VerifyRealmJwt = async () =>
        ok(markSignatureVerified({ ...validClaims, iss: "https://evil.example.com/realms/x" }));
      const res = await createApp(jwtDeps(verify)).request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.message).toBe("Invalid bearer token");
      expect(JSON.stringify(body)).not.toContain("evil.example.com");
    });

    it("rejects a wrong-aud JWT with 401 (does not fall through to team path)", async () => {
      const verify: VerifyRealmJwt = async () =>
        ok(markSignatureVerified({ ...validClaims, aud: "some-other-service" }));
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("unauthorized");
    });

    it("rejects an expired JWT with 401", async () => {
      const verify: VerifyRealmJwt = async () =>
        ok(markSignatureVerified({ ...validClaims, exp: NOW_SECONDS - 1 }));
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
    });

    it("rejects a JWT with a PRESENT-but-non-array `teams` claim (realm-mapper misconfig boundary) — 401, never accepted", async () => {
      // A realm `teams` mapper emitting a scalar string instead of a multivalued
      // array is a misconfiguration that must NOT be silently coerced (to "no
      // teams" or anything else). It threads through the REAL
      // validateRealmJwtClaims inside the middleware and must reject with 401.
      // The cast forges the malformed shape past the RealmJwtClaims type — the
      // runtime parse is exactly what we're pinning.
      const malformed = { ...validClaims, teams: "not-an-array" } as unknown as RealmJwtClaims;
      const verify: VerifyRealmJwt = async () => ok(markSignatureVerified(malformed));
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("unauthorized");
      // It must NOT have been accepted as a user with surprising teams.
      expect(body.identity).toBeUndefined();
    });

    it("rejects a JWT with a PRESENT `teams` array holding a non-string element (e.g. [123]) — 401", async () => {
      const malformed = { ...validClaims, teams: [123] } as unknown as RealmJwtClaims;
      const verify: VerifyRealmJwt = async () => ok(markSignatureVerified(malformed));
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("unauthorized");
    });

    it("uses the wall clock in SECONDS when no `now` is injected — a long-expired JWT is rejected, a future-exp one accepted (seconds-vs-ms pin)", async () => {
      // No injected `now`: the default branch is Math.floor(Date.now() / 1000).
      // An exp far in the past (UNIX SECONDS) must read as expired → 401.
      const expiredVerify: VerifyRealmJwt = async () =>
        ok(markSignatureVerified({ ...validClaims, exp: 1_000_000 })); // 1970-01-12, seconds
      const { now: _dropped, ...withoutNow } = jwtDeps(expiredVerify);
      void _dropped;
      const expiredRes = await createApp(withoutNow).request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(expiredRes.status).toBe(401);

      // The discriminating half: an exp one hour in the FUTURE (in seconds) must
      // be accepted. If the default clock were milliseconds (Date.now() without
      // /1000), `now` would dwarf any seconds-denominated exp and reject this too.
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      const validVerify: VerifyRealmJwt = async () =>
        ok(markSignatureVerified({ ...validClaims, exp: futureExp }));
      const { now: _dropped2, ...withoutNow2 } = jwtDeps(validVerify);
      void _dropped2;
      const okRes = await createApp(withoutNow2).request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(okRes.status).toBe(200);
      expect((await okRes.json()).identity.kind).toBe("user");
    });

    it("rejects a JWT with an invalid signature (verifier 'invalid') with 401", async () => {
      const verify: VerifyRealmJwt = async () =>
        err({ kind: "invalid", reason: "signature mismatch" });
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      // The internal reason must never leak to the client.
      expect(JSON.stringify(body)).not.toContain("signature mismatch");
    });

    it("returns 503 when the verifier reports infrastructure 'unavailable'", async () => {
      const verify: VerifyRealmJwt = async () =>
        err({ kind: "unavailable", reason: "JWKS fetch failed" });
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe("auth-service-unavailable");
    });

    it("returns 503 (fail closed) when the verifier throws unexpectedly", async () => {
      const verify: VerifyRealmJwt = async () => { throw new Error("boom in verifier"); };
      const app = createApp(jwtDeps(verify));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(JSON.stringify(body)).not.toContain("boom in verifier");
    });

    it("rejects a JWT-shaped token when NO verifier is configured (falls through to 401)", async () => {
      // No verifyRealmJwt → JWT path disabled → token is unknown to the team
      // store → 401. A JWT must never be accepted without signature verification.
      const app = createApp(createDeps());
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${FAKE_JWT}` },
      });
      expect(res.status).toBe(401);
    });

    // NOTE: there is deliberately NO "verifier wired without iss/aud policy"
    // test any more — `RealmJwtDeps` groups verifier + policy as one optional
    // unit, so that half-wired state is unrepresentable at the type level (the
    // former runtime 503 misconfig branch deleted itself with it).
  });

  describe("regression: admin + fug_ paths unchanged when JWT verifier is present", () => {
    // Even with a JWT verifier wired, the opaque paths must resolve exactly as
    // before — neither the admin token nor a `fug_` token is JWT-shaped.
    const verify: VerifyRealmJwt = async () => err({ kind: "invalid", reason: "should not be called" });
    const depsWithJwt = (
      seed: Array<{ team: string; token: TeamTokenShaped; grant: TokenGrant }> = [],
    ): AuthMiddlewareDeps => ({
      adminToken: ADMIN_TOKEN,
      tokenStore: createInMemoryTokenStore(seed),
      realmJwt: {
        verify,
        expectedIss: "https://kc.example.com/realms/fugue-platform",
        expectedAud: "fugue-host",
        authorizeUserRun: () => true,
      },
    });

    it("admin token still yields admin identity", async () => {
      const app = createApp(depsWithJwt());
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).identity).toEqual({ kind: "admin" });
    });

    it("fug_ team token still resolves to team identity", async () => {
      const rawToken = formatToken(crypto.getRandomValues(new Uint8Array(32)));
      const grant = { team: markTeam("team-a"), label: "Team A", createdAt: 1000 };
      const app = createApp(depsWithJwt([{ team: "team-a", token: rawToken, grant }]));
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${rawToken}` },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).identity).toEqual({ kind: "team", team: "team-a", label: "Team A" });
    });

    it("a token that is BOTH fug_-shaped AND JWT-shaped resolves via the TEAM path; the verifier records ZERO calls (review I5/A9)", async () => {
      // base64url admits 'f','u','g','_', so a `fug_` token CAN be JWT-shaped:
      // three dot-separated base64url segments whose first segment starts with
      // the team prefix. The `!isTeamTokenShape` guard must route it to the team
      // store — never the JWT path.
      const ambiguous = `fug_${"A".repeat(50)}.eyJzdWIiOiJ4In0.c2lnbmF0dXJl`;
      // Premise: the token genuinely satisfies BOTH structural predicates.
      expect(isTeamTokenShape(ambiguous)).toBe(true);
      expect(isJwtShape(ambiguous)).toBe(true);

      const verifierCalls: string[] = [];
      const recordingVerify: VerifyRealmJwt = async (t) => {
        verifierCalls.push(t);
        return err({ kind: "invalid", reason: "must never be called" });
      };
      const app = createApp({
        adminToken: ADMIN_TOKEN,
        tokenStore: createInMemoryTokenStore([]),
        realmJwt: {
          verify: recordingVerify,
          expectedIss: "https://kc.example.com/realms/fugue-platform",
          expectedAud: "fugue-host",
          authorizeUserRun: () => true,
        },
      });
      const res = await app.request("/protected", {
        headers: { Authorization: `Bearer ${ambiguous}` },
      });

      // TEAM-path outcome: no grant exists for it → 401 invalid_token …
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain("invalid_token");
      const body = await res.json();
      expect(body.message).toContain("Invalid");
      // … and the JWT verifier was NEVER consulted.
      expect(verifierCalls).toEqual([]);
    });
  });

  describe("health routes excluded (router-level concern)", () => {
    it("health routes registered before auth middleware bypass auth", async () => {
      const app = new Hono();
      // Health registered before auth (same as router.ts does)
      app.get("/health", (c) => c.json({ status: "ok" }));
      app.use("*", createAuthMiddleware(createDeps()));
      app.get("/protected", (c) => c.json({ ok: true }));

      const healthRes = await app.request("/health");
      expect(healthRes.status).toBe(200);

      const protectedRes = await app.request("/protected");
      expect(protectedRes.status).toBe(401);
    });
  });
});

// ---------------------------------------------------------------------------
// isJwtShape — structural compact-serialization pre-filter (direct unit cases)
// ---------------------------------------------------------------------------
//
// Exercised indirectly via the ambiguous-token routing test above; pinned
// directly here so a regression in the shape gate (which decides JWT-vs-team
// routing) is caught at the unit it lives in. The gate is STRUCTURAL only — a
// `true` result still defers trust entirely to the injected signature verifier.
describe("isJwtShape — structural JWT compact-serialization detector", () => {
  it("accepts exactly three non-empty base64url segments (header.payload.signature)", () => {
    expect(isJwtShape("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJl")).toBe(true);
    // base64url alphabet includes `-` and `_`, never `+`/`/`/`=`.
    expect(isJwtShape("ab-_.cd-_.ef-_")).toBe(true);
  });

  it("rejects a token without exactly three segments (2 or 4 dots-delimited parts)", () => {
    expect(isJwtShape("header.payload")).toBe(false);
    expect(isJwtShape("a.b.c.d")).toBe(false);
    expect(isJwtShape("justonesegment")).toBe(false);
  });

  it("rejects three parts when any segment is empty (leading/middle/trailing dot)", () => {
    expect(isJwtShape(".b.c")).toBe(false);
    expect(isJwtShape("a..c")).toBe(false);
    expect(isJwtShape("a.b.")).toBe(false);
    expect(isJwtShape("..")).toBe(false);
  });

  it("rejects a segment containing a non-base64url character (standard-base64 `+`/`/`/`=`, whitespace)", () => {
    expect(isJwtShape("ab+.cd.ef")).toBe(false);
    expect(isJwtShape("ab.cd/.ef")).toBe(false);
    expect(isJwtShape("ab.cd.ef=")).toBe(false);
    expect(isJwtShape("ab.cd. ef")).toBe(false);
  });

  it("rejects the empty string", () => {
    expect(isJwtShape("")).toBe(false);
  });
});
