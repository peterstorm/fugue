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
 * One table holds every case with each listener's answer to it; one loop per
 * listener drives the table, so a case cannot be covered on one listener and
 * forgotten on the other.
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
import type { HostError } from "../../domain/host-error.js";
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

type MiddlewareAnswer = {
  /** How the case's test name states the answer. */
  readonly label: string;
  readonly status: number;
  readonly body: Readonly<Record<string, string>>;
  /** The challenge header, or `null` for an answer that carries none. */
  readonly wwwAuthenticate: string | null;
};

/** The two answers the middleware owes: the 503 for an outage, the invalid-token 401 for a refused token. */
const SERVICE_UNAVAILABLE: MiddlewareAnswer = {
  label: "503",
  status: 503,
  body: { error: "auth-service-unavailable" },
  wwwAuthenticate: null,
};
const INVALID_TOKEN: MiddlewareAnswer = {
  label: "the invalid-token 401",
  status: 401,
  body: { error: "unauthorized", message: "Invalid bearer token" },
  wwwAuthenticate: "Bearer error=\"invalid_token\"",
};

type Case = {
  /** What the case presents, as the test name opens. */
  readonly situation: string;
  readonly wiring: Wiring;
  readonly bearer: string;
  readonly middleware: MiddlewareAnswer;
  readonly supervisor: HostError;
  /** The one stderr line, after the `<level> [<listener prefix>] ` both listeners write it under. */
  readonly diagnostic: { readonly level: "error" | "warn"; readonly line: string };
  /** How the test name states what reached stderr. */
  readonly reported: string;
};

const TO_STDERR = "and the diagnostic reaches stderr";

const CASES: readonly Case[] = [
  {
    situation: "a realm JWT whose verifier throws",
    wiring: { tokenStore: createInMemoryTokenStore([]), realmJwt: realmJwtVerifying(async () => { throw new Error("JWKS client exploded"); }) },
    bearer: JWT_SHAPED,
    middleware: SERVICE_UNAVAILABLE,
    supervisor: { kind: "auth-service-unavailable", operation: "jwt-verify" },
    diagnostic: { level: "error", line: "JWT verifier threw unexpectedly; error=JWKS client exploded;" },
    reported: TO_STDERR,
  },
  {
    situation: "a realm JWT whose verifier is unavailable",
    wiring: { tokenStore: createInMemoryTokenStore([]), realmJwt: realmJwtAnswering({ kind: "unavailable", reason: "JWKS fetch failed" }) },
    bearer: JWT_SHAPED,
    middleware: SERVICE_UNAVAILABLE,
    supervisor: { kind: "auth-service-unavailable", operation: "jwt-verify" },
    diagnostic: { level: "error", line: "JWT signature verification unavailable;" },
    reported: TO_STDERR,
  },
  {
    situation: "a realm JWT whose signature is rejected",
    wiring: { tokenStore: createInMemoryTokenStore([]), realmJwt: realmJwtAnswering({ kind: "invalid", reason: "signature mismatch" }) },
    bearer: JWT_SHAPED,
    middleware: INVALID_TOKEN,
    supervisor: { kind: "unauthorized", reason: "invalid token" },
    diagnostic: { level: "warn", line: "JWT signature verification rejected token;" },
    reported: TO_STDERR,
  },
  {
    situation: "a realm JWT whose claims fail validation",
    wiring: { tokenStore: createInMemoryTokenStore([]), realmJwt: realmJwtVerifying(async () => ok(WRONG_AUDIENCE_CLAIMS)) },
    bearer: JWT_SHAPED,
    middleware: INVALID_TOKEN,
    supervisor: { kind: "unauthorized", reason: "Invalid bearer token" },
    diagnostic: { level: "warn", line: "JWT claim validation failed; reason=token audience not accepted;" },
    reported: TO_STDERR,
  },
  {
    situation: "a token store answering unavailable",
    wiring: { tokenStore: unavailableStore },
    bearer: TEAM_TOKEN,
    middleware: SERVICE_UNAVAILABLE,
    supervisor: { kind: "redis-unavailable", operation: "token-resolve" },
    diagnostic: { level: "error", line: `Token store unavailable; ${STORE_OUTAGE_DATA};` },
    reported: "logged as the store outage and not as an unexpected failure",
  },
];

/** The case's stderr line as the listener logging under `prefix` writes it. */
const diagnosticUnder = (prefix: string, { level, line }: Case["diagnostic"]): string => `${level} [${prefix}] ${line}`;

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
  for (const row of CASES) {
    it(`${row.situation} still answers ${row.middleware.label}, ${row.reported}`, async () => {
      const { result, writes } = await withStderrCaptured(() => middlewareAnswer(row.wiring, row.bearer));

      expect(result.status).toBe(row.middleware.status);
      expect(result.headers.get("WWW-Authenticate")).toBe(row.middleware.wwwAuthenticate);
      expect(await result.json()).toMatchObject(row.middleware.body);
      expect(writes).toEqual([expect.stringContaining(diagnosticUnder("auth-middleware", row.diagnostic))]);
    });
  }
});

describe("authenticateIdentity with a logger that throws", () => {
  for (const row of CASES) {
    it(`${row.situation} still answers ${row.supervisor.kind}, ${row.reported}`, async () => {
      const { result, writes } = await withStderrCaptured(() => supervisorAnswer(row.wiring, row.bearer));

      expect(result).toEqual({ ok: false, error: row.supervisor });
      expect(writes).toEqual([expect.stringContaining(diagnosticUnder("supervisor", row.diagnostic))]);
    });
  }
});
