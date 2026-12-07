/**
 * Inbound bearer resolution, framework-neutral: one owner, two shells.
 *
 * The host answers a bearer token on two listeners: the Hono auth middleware
 * (`middleware/auth.ts`) and the supervisor's raw `Bun.serve` listener
 * (`authenticate-identity.ts`). Each resolution step they share has ONE owner
 * here, and each returns a typed result that takes no Hono `Context`, so
 * neither shell re-implements a step and neither depends on the other's
 * framework. Each shell only shapes the typed result into its own answer (a
 * Hono `Response`, or a `HostError`) and keeps its own log prefix (`origin`,
 * an `AuthListener`):
 *
 *   - `constantTimeEqual`: the admin-token compare (path 1).
 *   - `isJwtShape`: the structural pre-filter that routes a bearer to the realm
 *     JWT path (path 2). The delegated-token header parser reuses it.
 *   - `authenticateRealmJwt` + `logRealmJwtFailure`: the realm-JWT path
 *     (path 2), its typed failure `RealmJwtAuthFailure`, and the server-side
 *     diagnostic for each failure.
 *   - `resolveTeamGrant`: the `fug_` team-token path (path 3), logging any
 *     token-store failure.
 *
 * The resolution ORDER (admin → JWT → team) and the `!isTeamTokenShape` guard
 * stay in each shell, beside the answer each one owes. See
 * packages/host/docs/auth.md for the full design.
 */

import type { AuthIdentity, SignatureVerifiedClaims, JwtVerifyError } from "../domain/auth.js";
import type { TeamTokenShaped, TokenGrant } from "../domain/auth.js";
import { realmUserIdentityOf, describeAuthError } from "../domain/jwt-validation.js";
import type { AuthError, RealmJwtDeps } from "../domain/jwt-validation.js";
import type { LogPort, TokenStorePort } from "../ports.js";
import { match } from "ts-pattern";
import { err, safeErrorMessage, safeErrorStack } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";

/** The listener whose prefix a diagnostic carries: the Hono middleware or the supervisor's listener. */
export type AuthListener = "auth-middleware" | "supervisor";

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
export const logRealmJwtFailure = (logger: LogPort | undefined, origin: AuthListener, failure: RealmJwtAuthFailure): void =>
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
  origin: AuthListener,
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
