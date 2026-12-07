/**
 * Bearer token authentication middleware — team-scoped + user (OIDC) inbound.
 *
 * Three-path resolution, in the ACTUAL code order (admin → JWT → team):
 * 1. Admin token (env var) — constant-time check, no Redis, full access.
 * 2. fugue-platform OIDC JWT — entered only for a token that is NOT `fug_`-shaped
 *    AND is JWT-shaped, with a verifier configured. Signature verified via the
 *    INJECTED JWKS verifier, then pure claim validation (iss=realm,
 *    aud=fugue-host, exp>now, a GUID `entra_oid`/`entra_tid`). On success the
 *    identity is `{ kind: "user", sub, azp, entra, canRunDag }` (FR-306/307,
 *    built by `realmUserIdentityOf`) — `canRunDag`
 *    carries the wiring site's REQUIRED `authorizeUserRun` policy
 *    (`RealmJwtDeps`), the inbound run-gate decision for this user. FAIL
 *    CLOSED — never falls through to the team path on failure.
 * 3. Team token (`fug_`-shaped) — hash → Redis lookup → scoped access.
 *
 * Paths 2 and 3 each have ONE owner here that the supervisor's listener
 * (`authenticate-identity.ts`) reuses: `authenticateRealmJwt` +
 * `logRealmJwtFailure` for the realm JWT, `resolveTeamGrant` for the team
 * token. Each listener only shapes the owner's typed answer into its response.
 *
 * DISCRIMINATING JWT vs OPAQUE (fail-safe ordering):
 *   - The admin path is tried FIRST and is byte-unchanged. The admin token is an
 *     arbitrary high-entropy string, never JWT-shaped.
 *   - A token is treated as a JWT only if it is NOT the admin token, does NOT
 *     have the `fug_` team-token shape (`isTeamTokenShape`), AND matches the JWT
 *     compact-serialization shape: three non-empty base64url segments separated
 *     by dots (`a.b.c`). The `fug_` exclusion is enforced in code (not merely
 *     implied by today's token alphabet), so a `fug_` token is ALWAYS resolved by
 *     the team store, never the JWT path (review I5). This is a structural
 *     pre-filter only — the signature verifier remains authoritative; a
 *     structurally-JWT token still 401s unless the signature AND claims pass.
 *
 * Health/readiness probes are excluded (registered before this middleware in the router).
 * Sets `authIdentity` on Hono context for downstream authorization checks.
 *
 * Trust model: admin token (env) is root of trust; team tokens are hashed and
 * resolved via Redis; user JWTs are verified against the realm JWKS (injected).
 * See packages/host/docs/auth.md for full design.
 */

import type { Context, Next } from "hono";
import type { AuthIdentity, SignatureVerifiedClaims, JwtVerifyError } from "../../domain/auth.js";
import { isTeamTokenShape, type TeamTokenShaped } from "../../domain/auth.js";
import type { TokenGrant } from "../../domain/auth.js";
import { realmUserIdentityOf, describeAuthError, unauthorizedMessageOf } from "../../domain/jwt-validation.js";
import type { AuthError, RealmJwtDeps } from "../../domain/jwt-validation.js";
import type { LogPort, TokenStorePort } from "../../ports.js";
import { match } from "ts-pattern";
import { ok, err, safeErrorMessage, safeErrorStack } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { errorResponse } from "../response.js";
import { logWithoutThrowing } from "../../hitl/diagnostic-logging.js";

// ---------------------------------------------------------------------------
// Realm JWT verifier port (signature verification — INJECTED, never hardcoded)
// ---------------------------------------------------------------------------
// The port and its error type are DOMAIN types: the pure claim validator
// (`domain/jwt-validation.ts`) consumes the port, and adapters implement it, so
// the middleware shell imports them rather than owning them. They live in
// `domain/auth.ts` and are re-exported here because every dep bundle that wires
// the realm-JWT path names the verifier and its error together.
export type { JwtVerifyError, VerifyRealmJwt } from "../../domain/auth.js";

// ---------------------------------------------------------------------------
// Constant-time string comparison (timing-attack resistant)
// ---------------------------------------------------------------------------

/**
 * Constant-time string comparison. Iterates full max-length regardless
 * of content, preventing both prefix and length timing side-channels.
 */
export const constantTimeEqual = (a: string, b: string): boolean => {
  const maxLen = Math.max(a.length, b.length);
  let mismatch = a.length ^ b.length; // length difference contributes to result
  for (let i = 0; i < maxLen; i++) {
    mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return mismatch === 0;
};

// ---------------------------------------------------------------------------
// Middleware deps
// ---------------------------------------------------------------------------

// The JWT path's dep group is a DOMAIN type, owned beside the pure
// `realmUserIdentityOf` it feeds (`domain/jwt-validation.ts`); re-exported here
// because every wiring site that builds the middleware's deps names it.
export type { RealmJwtDeps } from "../../domain/jwt-validation.js";

export interface AuthMiddlewareDeps {
  /** The admin token from ADMIN_TOKEN env var */
  readonly adminToken: string;
  /** Token store for resolving team tokens */
  readonly tokenStore: TokenStorePort;
  /** Optional logger for diagnosing auth failures */
  readonly logger?: import("../../ports.js").LogPort;
  /**
   * The JWT inbound path: verifier + iss/aud policy as one inseparable group.
   * When omitted, the JWT path is disabled and a JWT-shaped token simply falls
   * through to a 401 (no signature can be verified → fail closed).
   */
  readonly realmJwt?: RealmJwtDeps;
  /**
   * Injected clock returning UNIX SECONDS, for `exp` checks (purity/testability).
   * When omitted, the wall clock (`Date.now()/1000`) is used.
   */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// JWT compact-serialization shape detector (structural pre-filter only)
// ---------------------------------------------------------------------------

/** One base64url segment: non-empty, only the base64url alphabet (no padding). */
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * True iff `token` looks like a JWT compact serialization: exactly three
 * non-empty base64url segments separated by dots (`header.payload.signature`).
 * This is a STRUCTURAL gate only — it decides which resolution path to try, not
 * whether the token is trusted. The injected signature verifier is authoritative.
 */
export const isJwtShape = (token: string): boolean => {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0 && BASE64URL_SEGMENT.test(p));
};

// ---------------------------------------------------------------------------
// Middleware factory
// ---------------------------------------------------------------------------

// Both Hono context shapes live in `env.js`; re-exported here for the
// middleware's own test call sites.
export type { AuthEnv } from "../env.js";

/**
 * The shared bearer-challenge 401. ONE encoding (round-38 cs-18) of the
 * status + `WWW-Authenticate` pair the header-shape rejections all owe the
 * caller: a challenge omitted from one of them would leave a client unable to
 * tell it should retry with credentials.
 */
const bearerChallenge = (c: Context, message: string): Response =>
  errorResponse(c, 401, "unauthorized", message, {
    headers: { "WWW-Authenticate": "Bearer" },
  });

/**
 * THE one 503 for an auth INFRASTRUCTURE failure (verifier throw, JWKS outage,
 * key rotation). Sharing it keeps the client-facing text uniformly free of the
 * server-side reason — which is logged, never returned — so no site can start
 * leaking why authentication is unavailable.
 */
const authServiceUnavailable = (c: Context): Response =>
  errorResponse(c, 503, "auth-service-unavailable",
    "Authentication service temporarily unavailable");

/**
 * THE one 401 for a token that was PRESENT but did not verify. Distinct from
 * `bearerChallenge` (header-shape problems, plain `Bearer` challenge): a
 * presented-but-invalid token owes the `invalid_token` error code so a client
 * knows to re-authenticate rather than merely add credentials.
 */
const invalidBearerToken = (c: Context, message = "Invalid bearer token"): Response =>
  errorResponse(c, 401, "unauthorized", message, {
    headers: { "WWW-Authenticate": "Bearer error=\"invalid_token\"" },
  });

/** Parse the `Authorization` header into the bearer token, or the 401 to return. */
const parseBearerToken = (c: Context): Result<string, Response> => {
  const authHeader = c.req.header("Authorization");

  if (!authHeader) {
    return err(bearerChallenge(c, "Missing Authorization header"));
  }

  if (!authHeader.startsWith("Bearer ")) {
    return err(bearerChallenge(c, "Authorization header must use Bearer scheme"));
  }

  const token = authHeader.slice(7); // "Bearer ".length

  if (token.length === 0) {
    return err(bearerChallenge(c, "Empty bearer token"));
  }
  return ok(token);
};

// ---------------------------------------------------------------------------
// The realm-JWT path — THE one token → identity owner for both listeners
// ---------------------------------------------------------------------------

/**
 * Why a realm JWT did not authenticate. `unavailable` is the verifier's
 * infrastructure (it threw, or answered its JWKS/network outage): not the
 * caller's fault, never a 401. `rejected` is the token itself: a bad signature
 * or an unparsable token, or claims that fail validation (wrong iss/aud,
 * expired, malformed, no Entra principal).
 */
export type RealmJwtAuthFailure =
  | { readonly kind: "unavailable"; readonly source: "verifier-threw" | "verifier-unavailable"; readonly reason: string }
  | { readonly kind: "rejected"; readonly error: RealmJwtRejection };

export type RealmJwtRejection =
  | { readonly stage: "signature"; readonly reason: string }
  | { readonly stage: "claims"; readonly error: AuthError };

/**
 * Authenticate a JWT-shaped bearer on the realm path (FR-306): the injected
 * verifier checks its signature, then `realmUserIdentityOf` validates its
 * claims against the clock (`now`, UNIX seconds; the wall clock when absent)
 * read after the signature verified. FAIL CLOSED: every failure is a typed
 * Err, never a fall-through. The Hono middleware and the supervisor listener
 * (authenticate-identity.ts) each map the Err to their own response.
 */
export const authenticateRealmJwt = async (
  realmJwt: RealmJwtDeps,
  token: string,
  now: (() => number) | undefined,
): Promise<Result<AuthIdentity, RealmJwtAuthFailure>> => {
  let verified: Result<SignatureVerifiedClaims, JwtVerifyError>;
  try {
    verified = await realmJwt.verify(token);
  } catch (e) {
    return err({ kind: "unavailable", source: "verifier-threw", reason: safeErrorMessage(e) });
  }
  if (!verified.ok) {
    return err(
      verified.error.kind === "unavailable"
        ? { kind: "unavailable", source: "verifier-unavailable", reason: verified.error.reason }
        : { kind: "rejected", error: { stage: "signature", reason: verified.error.reason } },
    );
  }
  // `exp` is UNIX seconds (OIDC). Injected `now` is expected to already be
  // in seconds (pure/testable); the default wall clock is ms → convert.
  const nowSeconds = now ? now() : Math.floor(Date.now() / 1000);
  // Attribution only: the verified bearer is not retained for any run (FR-004).
  const identity = realmUserIdentityOf(verified.value, realmJwt, nowSeconds);
  return identity.ok ? identity : err({ kind: "rejected", error: { stage: "claims", error: identity.error } });
};

/**
 * Log a realm-JWT failure server-side under `origin` (the listener's log
 * prefix). The reason never reaches the client, so without this log a JWKS
 * outage is a 503 storm, and a rejection a 401, with zero diagnostics. Total
 * on a logger that throws (the diagnostic goes to stderr instead): the caller
 * logs before it answers, so a throw here would replace the 503/401 with a 500.
 */
export const logRealmJwtFailure = (logger: LogPort | undefined, origin: string, failure: RealmJwtAuthFailure): void =>
  match(failure)
    .with({ kind: "unavailable", source: "verifier-threw" }, ({ reason }) =>
      logWithoutThrowing(logger, "error", `[${origin}] JWT verifier threw unexpectedly`, { error: reason }))
    .with({ kind: "unavailable", source: "verifier-unavailable" }, ({ reason }) =>
      logWithoutThrowing(logger, "error", `[${origin}] JWT signature verification unavailable`, { reason }))
    .with({ kind: "rejected", error: { stage: "signature" } }, ({ error }) =>
      logWithoutThrowing(logger, "warn", `[${origin}] JWT signature verification rejected token`, { reason: error.reason }))
    .with({ kind: "rejected", error: { stage: "claims" } }, ({ error }) =>
      logWithoutThrowing(logger, "warn", `[${origin}] JWT claim validation failed`, { reason: describeAuthError(error.error) }))
    .exhaustive();

/**
 * Path 2: fugue-platform OIDC JWT — first-class inbound mode (FR-306).
 * FAIL CLOSED: a JWT-shaped token that reaches here must be fully verified and
 * validated; it never falls through to the team path on failure. Verifier
 * infrastructure failure → 503; a rejected signature → the invalid-token 401;
 * failed claims → the invalid-token 401 with `unauthorizedMessageOf` (generic,
 * except the missing principal's claim names).
 */
const resolveJwtIdentity = async (
  c: Context,
  deps: AuthMiddlewareDeps,
  realmJwt: RealmJwtDeps,
  token: string,
): Promise<Result<AuthIdentity, Response>> => {
  const authenticated = await authenticateRealmJwt(realmJwt, token, deps.now);
  if (authenticated.ok) return authenticated;
  const failure = authenticated.error;
  logRealmJwtFailure(deps.logger, "auth-middleware", failure);
  return err(
    match(failure)
      .with({ kind: "unavailable" }, () => authServiceUnavailable(c))
      .with({ kind: "rejected", error: { stage: "signature" } }, () => invalidBearerToken(c))
      .with({ kind: "rejected", error: { stage: "claims" } }, ({ error }) => invalidBearerToken(c, unauthorizedMessageOf(error.error)))
      .exhaustive(),
  );
};

// ---------------------------------------------------------------------------
// The team-token path — THE one token → grant owner for both listeners
// ---------------------------------------------------------------------------

/**
 * Resolve a `fug_`-shaped team token's grant through the token store: the
 * grant, `null` for a token the store holds no grant for, or
 * `store-unavailable` when the store answered its outage as a typed Err or
 * threw. Either failure is logged server-side under `origin` (the listener's
 * log prefix) before it is answered: the reason never reaches the client, so
 * without the log a token-store outage is a 503 storm with zero diagnostics.
 * Total on whatever the store throws and on a logger that throws (the
 * diagnostic goes to stderr instead), so an outage is never relabelled as an
 * unexpected failure and never escapes as a 500. The Hono middleware and the
 * supervisor listener (authenticate-identity.ts) each map the answer to their
 * own response.
 */
export const resolveTeamGrant = async (
  tokenStore: TokenStorePort,
  token: TeamTokenShaped,
  logger: LogPort | undefined,
  origin: string,
): Promise<Result<TokenGrant | null, "store-unavailable">> => {
  try {
    const resolved = await tokenStore.resolve(token);
    if (resolved.ok) return resolved;
    logWithoutThrowing(logger, "error", `[${origin}] Token store unavailable`, {
      errorKind: resolved.error.kind,
      error: JSON.stringify(resolved.error),
    });
    return err("store-unavailable");
  } catch (e) {
    logWithoutThrowing(logger, "error", `[${origin}] Token resolution failed unexpectedly`, {
      error: safeErrorMessage(e),
      stack: safeErrorStack(e),
    });
    return err("store-unavailable");
  }
};

/**
 * Path 3: Team token, resolved by `resolveTeamGrant` (which logs any store
 * failure). Store unavailable → 503; no grant → the invalid-token 401.
 */
const resolveTeamIdentity = async (
  c: Context,
  deps: AuthMiddlewareDeps,
  token: TeamTokenShaped,
): Promise<Result<AuthIdentity, Response>> => {
  const grant = await resolveTeamGrant(deps.tokenStore, token, deps.logger, "auth-middleware");
  if (!grant.ok) return err(authServiceUnavailable(c));
  if (!grant.value) return err(invalidBearerToken(c));
  return ok({ kind: "team", team: grant.value.team, label: grant.value.label } satisfies AuthIdentity);
};

/**
 * Whether the token takes the JWT path. Only entered for a token that (a) a
 * verifier is configured for, (b) does NOT have the `fug_` team-token shape,
 * and (c) matches the JWT compact serialization. The `!isTeamTokenShape` guard
 * makes the documented contract load-bearing rather than incidental (review
 * I5): generated `fug_` tokens are base64url + dot-free so are never
 * JWT-shaped today, but a future `fug_` token containing two dots would
 * otherwise route to the JWT path and 401 instead of the team store.
 */
const jwtPathFor = (deps: AuthMiddlewareDeps, token: string): RealmJwtDeps | undefined =>
  deps.realmJwt && !isTeamTokenShape(token) && isJwtShape(token) ? deps.realmJwt : undefined;

/** Resolve a bearer token to an identity in the fixed order admin → JWT → team. */
const resolveIdentity = async (
  c: Context,
  deps: AuthMiddlewareDeps,
  token: string,
): Promise<Result<AuthIdentity, Response>> => {
  // Path 1: Admin token (constant-time, no Redis)
  if (constantTimeEqual(token, deps.adminToken)) {
    return ok({ kind: "admin" } satisfies AuthIdentity);
  }
  const realmJwt = jwtPathFor(deps, token);
  if (realmJwt) return resolveJwtIdentity(c, deps, realmJwt, token);
  // Not team-token shaped: refused without a lookup (ADR-0113).
  if (!isTeamTokenShape(token)) return err(invalidBearerToken(c));
  return resolveTeamIdentity(c, deps, token);
};

/**
 * Creates a Hono middleware that resolves bearer tokens to AuthIdentity.
 *
 * Resolution order (admin & team paths byte-unchanged for regression safety):
 * 1. Missing/malformed header → 401
 * 2. Admin token match (constant-time) → identity = admin
 * 3. JWT-shaped token + verifier configured → verify signature, validate claims
 *    → identity = user (or 401 invalid/expired/wrong-aud, 503 verifier infra)
 * 4. Hash token → Redis lookup → identity = team
 * 5. Not found → 401
 */
export const createAuthMiddleware = (deps: AuthMiddlewareDeps) => {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const bearer = parseBearerToken(c);
    if (!bearer.ok) return bearer.error;

    const resolved = await resolveIdentity(c, deps, bearer.value);
    if (!resolved.ok) return resolved.error;

    c.set("authIdentity", resolved.value);
    await next();
  };
};
