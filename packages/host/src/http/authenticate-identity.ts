/**
 * Inbound identity authentication (framework-agnostic).
 *
 * A LEAF auth primitive shared by the supervisor's raw `Bun.serve` listener
 * (`supervisor/supervisor.ts`) and the admin tenants handler
 * (`http/handlers/admin/tenants.ts`). It depends only on the domain auth model,
 * the `auth.ts` middleware primitives, and the narrow ports — never on the
 * supervisor orchestration module — so handlers no longer import "sideways/up"
 * into the supervisor factory just to reuse the auth path.
 */

import { match } from "ts-pattern";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { AuthIdentity } from "../domain/auth.js";
import { isTeamTokenShape, type TeamTokenShaped } from "../domain/auth.js";
import { authenticateRealmJwt, constantTimeEqual, isJwtShape, logRealmJwtFailure } from "./middleware/auth.js";
import type { RealmJwtAuthFailure } from "./middleware/auth.js";
import { unauthorizedMessageOf } from "../domain/jwt-validation.js";
import { logWithoutThrowing } from "../hitl/diagnostic-logging.js";
import type { RealmJwtDeps } from "../domain/jwt-validation.js";
import type { TokenStorePort, LogPort } from "../ports.js";

/**
 * Authenticate an inbound bearer token to an `AuthIdentity`, REUSING the exact
 * primitives the Hono `auth.ts` middleware uses (constant-time admin compare,
 * JWT-shape pre-filter + injected verifier + claim validation, hashed team-token
 * lookup) — but without a Hono context, because the supervisor's listener is a
 * raw `Bun.serve` fetch handler. Same resolution ORDER and same fail-closed
 * semantics as the middleware:
 *   1. admin token (constant-time) → admin
 *   2. JWT-shaped + verifier configured → verify signature + validate claims → user
 *   3. team token (`fug_`) → hash → store lookup → team
 *   4. otherwise → unauthorized
 *
 * Returns `Result<AuthIdentity, HostError>` so the listener maps the error to a
 * status uniformly. An auth-infrastructure failure (JWKS/store outage) surfaces
 * as `redis-unavailable` (503) — the closest existing 503 host error — mirroring
 * the middleware's "auth-service-unavailable" branch, never a 401 that would
 * imply a bad credential.
 */
export interface AuthDeps {
  readonly adminToken: string;
  readonly tokenStore: TokenStorePort;
  readonly realmJwt?: RealmJwtDeps;
  readonly logger?: LogPort;
  /** UNIX-seconds clock for `exp` checks (testability); defaults to wall clock. */
  readonly now?: () => number;
}

export const authenticateIdentity = async (
  deps: AuthDeps,
  authHeader: string | undefined,
): Promise<Result<AuthIdentity, HostError>> => {
  if (authHeader === undefined || !authHeader.startsWith("Bearer ")) {
    return err({ kind: "unauthorized", reason: "missing or malformed Authorization header" });
  }
  const token = authHeader.slice(7);
  if (token.length === 0) {
    return err({ kind: "unauthorized", reason: "empty bearer token" });
  }

  // Path 1: admin token (constant-time, no I/O).
  if (constantTimeEqual(token, deps.adminToken)) {
    return ok({ kind: "admin" });
  }

  // Path 2: fugue-platform OIDC JWT. Only when a verifier is wired AND the token
  // is JWT-shaped and NOT `fug_`-shaped. FAIL CLOSED — never falls through to the
  // team path on a verification/claim failure.
  if (deps.realmJwt && !isTeamTokenShape(token) && isJwtShape(token)) {
    return authenticateRealmUser(deps, deps.realmJwt, token);
  }

  // Path 3: team token — the store digests and looks it up. Not team-token
  // shaped: refused without a lookup (ADR-0113: no stored token lacks the
  // shape, because admin creation and bootstrap both mint or require it).
  if (!isTeamTokenShape(token)) {
    return err({ kind: "unauthorized", reason: "invalid token" });
  }
  return resolveTeamToken(deps, token);
};

/**
 * Path 2: the realm JWT, authenticated by the middleware's own owner
 * (`authenticateRealmJwt`) and logged by its `logRealmJwtFailure`. Verifier
 * infrastructure failure → redis-unavailable (503); a rejected signature →
 * unauthorized "invalid token"; failed claims → unauthorized with
 * `unauthorizedMessageOf`.
 */
const authenticateRealmUser = async (
  deps: AuthDeps,
  realmJwt: RealmJwtDeps,
  token: string,
): Promise<Result<AuthIdentity, HostError>> => {
  const authenticated = await authenticateRealmJwt(realmJwt, token, deps.now);
  if (authenticated.ok) return authenticated;
  const failure = authenticated.error;
  logRealmJwtFailure(deps.logger, "supervisor", failure);
  return err(
    match<RealmJwtAuthFailure, HostError>(failure)
      .with({ kind: "unavailable" }, () => ({ kind: "redis-unavailable", operation: "jwt-verify" }))
      .with({ kind: "rejected", error: { stage: "signature" } }, () => ({ kind: "unauthorized", reason: "invalid token" }))
      .with({ kind: "rejected", error: { stage: "claims" } }, ({ error }) => ({ kind: "unauthorized", reason: unauthorizedMessageOf(error.error) }))
      .exhaustive(),
  );
};

/** Path 3: resolve the team token's grant from the token store. */
const resolveTeamToken = async (
  deps: AuthDeps,
  token: TeamTokenShaped,
): Promise<Result<AuthIdentity, HostError>> => {
  try {
    const resolveResult = await deps.tokenStore.resolve(token);
    if (!resolveResult.ok) {
      // Total on a throwing logger, so the catch below never relabels the outage.
      logWithoutThrowing(deps.logger, "error", "[supervisor] Token store unavailable", { errorKind: resolveResult.error.kind });
      return err({ kind: "redis-unavailable", operation: "token-resolve" });
    }
    const grant = resolveResult.value;
    if (!grant) {
      return err({ kind: "unauthorized", reason: "invalid token" });
    }
    return ok({ kind: "team", team: grant.team, label: grant.label });
  } catch (e) {
    // Total on whatever was thrown, and on a logger that throws: the answer is the store being unavailable.
    logWithoutThrowing(deps.logger, "error", "[supervisor] Token resolution failed unexpectedly", { error: safeErrorMessage(e) });
    return err({ kind: "redis-unavailable", operation: "token-resolve" });
  }
};
