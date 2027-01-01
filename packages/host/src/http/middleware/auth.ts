/**
 * Bearer authentication middleware, the Hono shell over `../auth-resolution.ts`.
 * Order: admin token (constant-time) → realm OIDC JWT (FR-306/307; only for a
 * JWT-shaped, non-`fug_` token with a verifier wired; fail closed, never
 * falling through to the team path) → `fug_` team token via the store.
 * Sets `authIdentity`. Routes registered before it (probes, Bot endpoint) are
 * unauthenticated. See packages/host/docs/auth.md.
 */

import type { Context, Next } from "hono";
import type { AuthIdentity } from "../../domain/auth.js";
import { isTeamTokenShape, type TeamTokenShaped } from "../../domain/auth.js";
import { unauthorizedMessageOf } from "../../domain/jwt-validation.js";
import type { RealmJwtDeps } from "../../domain/jwt-validation.js";
import type { TokenStorePort } from "../../ports.js";
import { match } from "ts-pattern";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { errorResponse } from "../response.js";
import {
  authenticateRealmJwt,
  constantTimeEqual,
  isJwtShape,
  logRealmJwtFailure,
  resolveTeamGrant,
} from "../auth-resolution.js";

// Domain types re-exported for the sites that wire the middleware's deps.
export type { JwtVerifyError, VerifyRealmJwt } from "../../domain/auth.js";
export type { RealmJwtDeps } from "../../domain/jwt-validation.js";
export type { AuthEnv } from "../env.js";

export interface AuthMiddlewareDeps {
  /** ADMIN_TOKEN. Unset on a worker, which grants admin to no bearer (#229). */
  readonly adminToken?: string | undefined;
  readonly tokenStore: TokenStorePort;
  readonly logger?: import("../../ports.js").LogPort | undefined;
  /** Omitted: a JWT-shaped token falls through to a 401 (fail closed). */
  readonly realmJwt?: RealmJwtDeps | undefined;
  /** UNIX-seconds clock for `exp` checks; defaults to wall clock. */
  readonly now?: () => number;
}

/** The 401 every header-shape rejection owes, with its `WWW-Authenticate: Bearer` challenge. */
const bearerChallenge = (c: Context, message: string): Response =>
  errorResponse(c, 401, "unauthorized", message, {
    headers: { "WWW-Authenticate": "Bearer" },
  });

/** The one 503 for an auth infrastructure failure: the reason is logged, never returned. */
const authServiceUnavailable = (c: Context): Response =>
  errorResponse(c, 503, "auth-service-unavailable",
    "Authentication service temporarily unavailable");

/**
 * A presented token that did not verify owes `invalid_token`, so the client
 * re-authenticates rather than merely adding credentials.
 */
const invalidBearerToken = (c: Context, message = "Invalid bearer token"): Response =>
  errorResponse(c, 401, "unauthorized", message, {
    headers: { "WWW-Authenticate": "Bearer error=\"invalid_token\"" },
  });

const parseBearerToken = (c: Context): Result<string, Response> => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader) return err(bearerChallenge(c, "Missing Authorization header"));
  if (!authHeader.startsWith("Bearer ")) return err(bearerChallenge(c, "Authorization header must use Bearer scheme"));
  const token = authHeader.slice("Bearer ".length);
  if (token.length === 0) return err(bearerChallenge(c, "Empty bearer token"));
  return ok(token);
};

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

/** `resolveTeamGrant` logs any store failure. */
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
 * The `!isTeamTokenShape` guard keeps a `fug_` token on the team store even if
 * a future `fug_` token ever contained two dots.
 */
const jwtPathFor = (deps: AuthMiddlewareDeps, token: string): RealmJwtDeps | undefined =>
  deps.realmJwt && !isTeamTokenShape(token) && isJwtShape(token) ? deps.realmJwt : undefined;

/** Fixed order: admin → JWT → team. */
const resolveIdentity = async (
  c: Context,
  deps: AuthMiddlewareDeps,
  token: string,
): Promise<Result<AuthIdentity, Response>> => {
  if (deps.adminToken !== undefined && constantTimeEqual(token, deps.adminToken)) {
    return ok({ kind: "admin" } satisfies AuthIdentity);
  }
  const realmJwt = jwtPathFor(deps, token);
  if (realmJwt) return resolveJwtIdentity(c, deps, realmJwt, token);
  // Not team-token shaped: refused without a lookup (ADR-0113).
  if (!isTeamTokenShape(token)) return err(invalidBearerToken(c));
  return resolveTeamIdentity(c, deps, token);
};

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
