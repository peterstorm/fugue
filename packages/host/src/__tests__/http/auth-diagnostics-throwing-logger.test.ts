/**
 * A logger that throws never changes an auth answer (#78). On both listeners'
 * auth paths (the host's Hono middleware and the supervisor's
 * `authenticateIdentity`), a realm-JWT failure and a token-store outage answer
 * exactly as they would with a working logger, and the diagnostic the logger
 * could not take reaches stderr instead: the realm-JWT diagnostic is not an
 * escaped exception (a 500, a rejected promise), and the token-store one is not
 * relabelled as an unexpected resolution failure.
 *
 * The thrown-store case (the `catch` path) is in team-token-unexpected-failure.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { err } from "@fuguejs/framework";
import { authenticateIdentity } from "../../http/authenticate-identity.js";
import { createAuthMiddleware, type AuthEnv, type JwtVerifyError, type RealmJwtDeps } from "../../http/middleware/auth.js";
import { createInMemoryTokenStore } from "../../adapters/token-store.js";
import type { LogPort, TokenStorePort } from "../../ports.js";
import { withStderrCaptured } from "../fixtures/stderr-capture.js";
import { teamToken } from "../fixtures/team-token.js";

const ADMIN_TOKEN = "admin-secret-token-long-enough";
const TEAM_TOKEN = teamToken("throwing-logger");
// Three base64url segments: the JWT path's structural pre-filter. The injected
// verifier decides the outcome, so the bytes are irrelevant.
const JWT_SHAPED = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJl";

const throwingLogger: LogPort = {
  info: () => { throw new Error("logger down"); },
  warn: () => { throw new Error("logger down"); },
  error: () => { throw new Error("logger down"); },
};

/** The realm-JWT path with a verifier that answers `answer` for every token. */
const realmJwtAnswering = (answer: JwtVerifyError): RealmJwtDeps => ({
  verify: async () => err(answer),
  expectedIss: "https://kc.example.com/realms/fugue-platform",
  expectedAud: "fugue-host",
  authorizeUserRun: () => true,
});

const VERIFIER_UNAVAILABLE = realmJwtAnswering({ kind: "unavailable", reason: "JWKS fetch failed" });
const SIGNATURE_REJECTED = realmJwtAnswering({ kind: "invalid", reason: "signature mismatch" });

/** A token store whose lookup answers the outage as a typed Err (it does not throw). */
const unavailableStore: TokenStorePort = {
  resolve: async () => err({ kind: "redis-unavailable", operation: "resolve" }),
  store: async () => err({ kind: "redis-unavailable", operation: "store" }),
  listTeams: async () => err({ kind: "redis-unavailable", operation: "listTeams" }),
  revoke: async () => err({ kind: "redis-unavailable", operation: "revoke" }),
};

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

  it("a token store answering unavailable still answers 503, logged as the store outage and not as an unexpected failure", async () => {
    const { result, writes } = await withStderrCaptured(() => middlewareAnswer({ tokenStore: unavailableStore }, TEAM_TOKEN));

    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ error: "auth-service-unavailable" });
    expect(writes).toEqual([expect.stringContaining("error [auth-middleware] Token store unavailable;")]);
  });
});

describe("authenticateIdentity with a logger that throws", () => {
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

  it("a token store answering unavailable still answers redis-unavailable, logged as the store outage and not as an unexpected failure", async () => {
    const { result, writes } = await withStderrCaptured(() => supervisorAnswer({ tokenStore: unavailableStore }, TEAM_TOKEN));

    expect(result).toEqual({ ok: false, error: { kind: "redis-unavailable", operation: "token-resolve" } });
    expect(writes).toEqual([expect.stringContaining("error [supervisor] Token store unavailable;")]);
  });
});
