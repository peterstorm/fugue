/**
 * Inbound bearer resolution steps, framework-neutral, shared by the two
 * listeners: the Hono auth middleware (`middleware/auth.ts`) and the
 * supervisor's raw `Bun.serve` listener (`authenticate-identity.ts`). Each
 * shell keeps the resolution order (admin → JWT → team) and shapes the typed
 * results into its own answer. See packages/host/docs/auth.md.
 */

import type { AuthIdentity, SignatureVerifiedClaims, JwtVerifyError } from "../domain/auth.js";
import type { TeamTokenShaped, TokenGrant } from "../domain/auth.js";
import { realmUserIdentityOf, describeAuthError } from "../domain/jwt-validation.js";
import type { AuthError, RealmJwtDeps } from "../domain/jwt-validation.js";
import type { LogPort, TokenStorePort } from "../ports.js";
import { match } from "ts-pattern";
import { err, safeErrorMessage, safeErrorStack } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { logWithoutThrowing } from "../diagnostic-logging.js";

/** The listener whose prefix a diagnostic carries: the Hono middleware or the supervisor's listener. */
export type AuthListener = "auth-middleware" | "supervisor";

/** Iterates the full max length regardless of content: no prefix or length timing side-channel. */
export const constantTimeEqual = (a: string, b: string): boolean => {
  const maxLen = Math.max(a.length, b.length);
  let mismatch = a.length ^ b.length; // length difference contributes to result
  for (let i = 0; i < maxLen; i++) {
    mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return mismatch === 0;
};

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * Three non-empty base64url segments (`header.payload.signature`). Structural
 * only: it picks the resolution path; the signature verifier decides trust.
 */
export const isJwtShape = (token: string): boolean => {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0 && BASE64URL_SEGMENT.test(p));
};

/**
 * `unavailable` is the verifier's infrastructure (threw, or JWKS/network
 * outage): never a 401. `rejected` is the token itself (signature or claims).
 */
export type RealmJwtAuthFailure =
  | { readonly kind: "unavailable"; readonly source: "verifier-threw" | "verifier-unavailable"; readonly reason: string }
  | { readonly kind: "rejected"; readonly error: RealmJwtRejection };

export type RealmJwtRejection =
  | { readonly stage: "signature"; readonly reason: string }
  | { readonly stage: "claims"; readonly error: AuthError };

/**
 * The realm path (FR-306): signature, then claims against `now` (UNIX
 * seconds), read after the signature verified. Fail closed: every failure is
 * a typed Err.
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
  const nowSeconds = now ? now() : Math.floor(Date.now() / 1000);
  // Attribution only: the verified bearer is not retained for any run (FR-004).
  const identity = realmUserIdentityOf(verified.value, realmJwt, nowSeconds);
  return identity.ok ? identity : err({ kind: "rejected", error: { stage: "claims", error: identity.error } });
};

/**
 * The reason never reaches the client, so this log is the only diagnostic.
 * Total on a throwing logger: the caller logs before it answers, so a throw
 * here would turn the 503/401 into a 500.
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

/**
 * `null` when the store holds no grant; `store-unavailable` when it answered
 * an outage or threw. Failures are logged (the only diagnostic). Total on a
 * throwing store and a throwing logger, so an outage never escapes as a 500.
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
