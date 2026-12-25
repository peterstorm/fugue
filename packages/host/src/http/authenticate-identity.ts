/**
 * Inbound identity authentication without a Hono context, for the
 * supervisor's raw `Bun.serve` listener and the admin tenants handler. A leaf:
 * it must not import the Hono middleware or the supervisor module.
 */

import { match } from "ts-pattern";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { authServiceUnavailable } from "../domain/host-error.js";
import type { AuthIdentity } from "../domain/auth.js";
import { isTeamTokenShape, type TeamTokenShaped } from "../domain/auth.js";
import { authenticateRealmJwt, constantTimeEqual, isJwtShape, logRealmJwtFailure, resolveTeamGrant } from "./auth-resolution.js";
import type { RealmJwtAuthFailure } from "./auth-resolution.js";
import { unauthorizedMessageOf } from "../domain/jwt-validation.js";
import type { RealmJwtDeps } from "../domain/jwt-validation.js";
import type { TokenStorePort, LogPort } from "../ports.js";

export interface AuthDeps {
  readonly adminToken: string;
  readonly tokenStore: TokenStorePort;
  readonly realmJwt?: RealmJwtDeps | undefined;
  readonly logger?: LogPort;
  /** UNIX-seconds clock for `exp` checks; defaults to wall clock. */
  readonly now?: () => number;
}

/**
 * Same owners (`auth-resolution.ts`), resolution order and fail-closed
 * semantics as `middleware/auth.ts`: admin (constant-time), then realm JWT,
 * then team token, else unauthorized. An auth-infrastructure failure is a 503,
 * never a 401 that would imply a bad credential: `auth-service-unavailable`
 * when the JWT verifier cannot judge a token, `redis-unavailable` when the
 * team-token store cannot be read.
 */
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

  if (constantTimeEqual(token, deps.adminToken)) {
    return ok({ kind: "admin" });
  }

  // Fail closed: a JWT failing verification never falls through to the team path.
  if (deps.realmJwt && !isTeamTokenShape(token) && isJwtShape(token)) {
    return authenticateRealmUser(deps, deps.realmJwt, token);
  }

  // Not team-token shaped: refused without a lookup (ADR-0113: every stored token has the shape).
  if (!isTeamTokenShape(token)) {
    return err({ kind: "unauthorized", reason: "invalid token" });
  }
  return resolveTeamToken(deps, token);
};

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
      .with({ kind: "unavailable" }, () => authServiceUnavailable("jwt-verify"))
      .with({ kind: "rejected", error: { stage: "signature" } }, () => ({ kind: "unauthorized", reason: "invalid token" }))
      .with({ kind: "rejected", error: { stage: "claims" } }, ({ error }) => ({ kind: "unauthorized", reason: unauthorizedMessageOf(error.error) }))
      .exhaustive(),
  );
};

/** `resolveTeamGrant` logs any store failure. */
const resolveTeamToken = async (
  deps: AuthDeps,
  token: TeamTokenShaped,
): Promise<Result<AuthIdentity, HostError>> => {
  const grant = await resolveTeamGrant(deps.tokenStore, token, deps.logger, "supervisor");
  if (!grant.ok) return err({ kind: "redis-unavailable", operation: "token-resolve" });
  if (!grant.value) return err({ kind: "unauthorized", reason: "invalid token" });
  return ok({ kind: "team", team: grant.value.team, label: grant.value.label });
};
