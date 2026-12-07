/**
 * A logger that throws never changes an auth answer (#78). On both listeners'
 * auth paths (the host's Hono middleware and the supervisor's
 * `authenticateIdentity`), every realm-JWT failure `logRealmJwtFailure` logs
 * (a verifier that throws, one that answers unavailable, a rejected signature,
 * claims that fail validation) and a token-store outage answer exactly as they
 * would with a working logger, and the diagnostic the logger could not take
 * reaches stderr instead: the realm-JWT diagnostic is not an escaped exception
 * (a 500, a rejected promise), and the token-store one is not relabelled as an
 * unexpected resolution failure.
 *
 * The thrown-store case (the `catch` path) is in team-token-unexpected-failure.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { err, ok } from "@fuguejs/framework";
import { authenticateIdentity } from "../../http/authenticate-identity.js";
import { createAuthMiddleware, type AuthEnv, type JwtVerifyError, type RealmJwtDeps } from "../../http/middleware/auth.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import { markSignatureVerified, type SignatureVerifiedClaims, type VerifyRealmJwt } from "../../domain/auth.js";
import type { TokenStorePort } from "../../ports.js";
import { throwingLogger, withStderrCaptured } from "../fixtures/stderr-capture.js";
import { teamToken } from "../fixtures/team-token.js";

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const TEAM_TOKEN = teamToken("throwing-logger");
// Three base64url segments: the JWT path's structural pre-filter. The injected
// verifier decides the outcome, so the bytes are irrelevant.
const JWT_SHAPED = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJl";
const EXPECTED_ISS = "https://kc.example.com/realms/fugue-platform";
const EXPECTED_AUD = "fugue-host";

/** The realm-JWT path with `verify` as its injected verifier. */
const realmJwtVerifying = (verify: VerifyRealmJwt): RealmJwtDeps => ({
  verify,
  expectedIss: EXPECTED_ISS,
  expectedAud: EXPECTED_AUD,
  authorizeUserRun: () => true,
});

/** The realm-JWT path with a verifier that answers `answer` for every token. */
const realmJwtAnswering = (answer: JwtVerifyError): RealmJwtDeps => realmJwtVerifying(async () => err(answer));

/**
 * Claims whose signature verified but which name another audience: the claim
 * validation, not the verifier, refuses them. Everything else is valid.
 */
const WRONG_AUDIENCE_CLAIMS: SignatureVerifiedClaims = markSignatureVerified({
  iss: EXPECTED_ISS,
  aud: "another-host",
  exp: 9_999_999_999,
  sub: "user-123",
  azp: "client-1",
  teams: [],
  entra_oid: "6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f",
  entra_tid: "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9",
});

const VERIFIER_THREW = realmJwtVerifying(async () => { throw new Error("JWKS client exploded"); });
const VERIFIER_UNAVAILABLE = realmJwtAnswering({ kind: "unavailable", reason: "JWKS fetch failed" });
const SIGNATURE_REJECTED = realmJwtAnswering({ kind: "invalid", reason: "signature mismatch" });
const CLAIMS_REJECTED = realmJwtVerifying(async () => ok(WRONG_AUDIENCE_CLAIMS));

/** A token store whose lookup answers the outage as a typed Err (it does not throw). */
const unavailableStore: TokenStorePort = {
  resolve: async () => err({ kind: "redis-unavailable", operation: "resolve" }),
  store: async () => err({ kind: "redis-unavailable", operation: "store" }),
  listTeams: async () => err({ kind: "redis-unavailable", operation: "listTeams" }),
  revoke: async () => err({ kind: "redis-unavailable", operation: "revoke" }),
};

/** The typed Err's diagnostic data, as `resolveTeamGrant` logs it for either listener. */
const STORE_OUTAGE_DATA = `errorKind=redis-unavailable error=${JSON.stringify({ kind: "redis-unavailable", operation: "resolve" })}`;

type Wiring = {
  readonly tokenStore: TokenStorePort;
  readonly realmJwt?: RealmJwtDeps;
};

/** The middleware's answer to `bearer`, with the throwing logger wired. */
const middlewareAnswer = async ({ tokenStore, realmJwt }: Wiring, bearer: string): Promise<Response> => {
  const app = new Hono<AuthEnv>();
  app.use("*", createAuthMiddleware({ adminToken: ADMIN_TOKEN, tokenStore, logger: throwingLogger, realmJwt }));
  app.get("/protected", (c) => c.json({ reached: true }));
  return app.request("/protected", { headers: { Authorization: `Bearer ${bearer}` } });
};

/** `authenticateIdentity`'s answer to `bearer`, with the throwing logger wired. */
const supervisorAnswer = ({ tokenStore, realmJwt }: Wiring, bearer: string) =>
  authenticateIdentity({ adminToken: ADMIN_TOKEN, tokenStore, logger: throwingLogger, realmJwt }, `Bearer ${bearer}`);

describe("auth middleware with a logger that throws", () => {
  it("a realm JWT whose verifier throws still answers 503, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      middlewareAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: VERIFIER_THREW }, JWT_SHAPED));

    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ error: "auth-service-unavailable" });
    expect(writes).toEqual([expect.stringContaining("error [auth-middleware] JWT verifier threw unexpectedly; error=JWKS client exploded;")]);
  });

  it("a realm JWT whose verifier is unavailable still answers 503, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      middlewareAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: VERIFIER_UNAVAILABLE }, JWT_SHAPED));

    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ error: "auth-service-unavailable" });
    expect(writes).toEqual([expect.stringContaining("error [auth-middleware] JWT signature verification unavailable;")]);
  });

  it("a realm JWT whose signature is rejected still answers the invalid-token 401, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      middlewareAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: SIGNATURE_REJECTED }, JWT_SHAPED));

    expect(result.status).toBe(401);
    expect(result.headers.get("WWW-Authenticate")).toBe("Bearer error=\"invalid_token\"");
    expect(await result.json()).toMatchObject({ error: "unauthorized", message: "Invalid bearer token" });
    expect(writes).toEqual([expect.stringContaining("warn [auth-middleware] JWT signature verification rejected token;")]);
  });

  it("a realm JWT whose claims fail validation still answers the invalid-token 401, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      middlewareAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: CLAIMS_REJECTED }, JWT_SHAPED));

    expect(result.status).toBe(401);
    expect(result.headers.get("WWW-Authenticate")).toBe("Bearer error=\"invalid_token\"");
    expect(await result.json()).toMatchObject({ error: "unauthorized", message: "Invalid bearer token" });
    expect(writes).toEqual([expect.stringContaining("warn [auth-middleware] JWT claim validation failed; reason=token audience not accepted;")]);
  });

  it("a token store answering unavailable still answers 503, logged as the store outage and not as an unexpected failure", async () => {
    const { result, writes } = await withStderrCaptured(() => middlewareAnswer({ tokenStore: unavailableStore }, TEAM_TOKEN));

    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ error: "auth-service-unavailable" });
    expect(writes).toEqual([expect.stringContaining(`error [auth-middleware] Token store unavailable; ${STORE_OUTAGE_DATA};`)]);
  });
});

describe("authenticateIdentity with a logger that throws", () => {
  it("a realm JWT whose verifier throws still answers redis-unavailable, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      supervisorAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: VERIFIER_THREW }, JWT_SHAPED));

    expect(result).toEqual({ ok: false, error: { kind: "redis-unavailable", operation: "jwt-verify" } });
    expect(writes).toEqual([expect.stringContaining("error [supervisor] JWT verifier threw unexpectedly; error=JWKS client exploded;")]);
  });

  it("a realm JWT whose verifier is unavailable still answers redis-unavailable, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      supervisorAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: VERIFIER_UNAVAILABLE }, JWT_SHAPED));

    expect(result).toEqual({ ok: false, error: { kind: "redis-unavailable", operation: "jwt-verify" } });
    expect(writes).toEqual([expect.stringContaining("error [supervisor] JWT signature verification unavailable;")]);
  });

  it("a realm JWT whose signature is rejected still answers unauthorized, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      supervisorAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: SIGNATURE_REJECTED }, JWT_SHAPED));

    expect(result).toEqual({ ok: false, error: { kind: "unauthorized", reason: "invalid token" } });
    expect(writes).toEqual([expect.stringContaining("warn [supervisor] JWT signature verification rejected token;")]);
  });

  it("a realm JWT whose claims fail validation still answers unauthorized, and the diagnostic reaches stderr", async () => {
    const { result, writes } = await withStderrCaptured(() =>
      supervisorAnswer({ tokenStore: createInMemoryTokenStore([]), realmJwt: CLAIMS_REJECTED }, JWT_SHAPED));

    expect(result).toEqual({ ok: false, error: { kind: "unauthorized", reason: "Invalid bearer token" } });
    expect(writes).toEqual([expect.stringContaining("warn [supervisor] JWT claim validation failed; reason=token audience not accepted;")]);
  });

  it("a token store answering unavailable still answers redis-unavailable, logged as the store outage and not as an unexpected failure", async () => {
    const { result, writes } = await withStderrCaptured(() => supervisorAnswer({ tokenStore: unavailableStore }, TEAM_TOKEN));

    expect(result).toEqual({ ok: false, error: { kind: "redis-unavailable", operation: "token-resolve" } });
    expect(writes).toEqual([expect.stringContaining(`error [supervisor] Token store unavailable; ${STORE_OUTAGE_DATA};`)]);
  });
});
