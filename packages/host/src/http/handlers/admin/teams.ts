/**
 * Admin team token provisioning: POST, GET /admin/teams and
 * DELETE /admin/teams/:team. Admin identity is enforced by router grouping.
 */

import type { Context } from "hono";
import { formatToken, markTeam, canonicalizeTeamName } from "../../../domain/auth.js";
import type { TokenGrant, AuthIdentity } from "../../../domain/auth.js";
import type { TokenStorePort } from "../../../ports.js";
import { errorResponse } from "../../response.js";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";

export interface AdminHandlerDeps {
  readonly tokenStore: TokenStorePort;
  readonly clock: () => number;
  readonly generateRandomBytes: () => Uint8Array;
}

/** Defense in depth: unreachable when the router is wired correctly. */
const requireAdmin = (c: Context): Response | null => {
  const identity = c.get("authIdentity") as AuthIdentity | undefined;
  if (!identity || identity.kind !== "admin") {
    return errorResponse(c, 403, "forbidden", "Admin access required");
  }
  return null;
};

interface CreateTeamRequest {
  readonly teamName: string;
  readonly teamLabel: string;
}

const parseCreateTeamRequest = async (c: Context): Promise<Result<CreateTeamRequest, Response>> => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return err(errorResponse(c, 400, "body-parse-failed", "Request body must be valid JSON"));
  }

  if (!body || typeof body !== "object") {
    return err(errorResponse(c, 400, "input-validation-failed", "Request body must be an object"));
  }

  const { team, label } = body as Record<string, unknown>;

  if (!team || typeof team !== "string" || team.trim().length === 0) {
    return err(errorResponse(c, 400, "input-validation-failed", "\"team\" field is required and must be a non-empty string"));
  }

  const teamName = canonicalizeTeamName(team);
  const teamLabel = typeof label === "string" && label.trim().length > 0
    ? label.trim()
    : `${teamName} token`;

  // DNS-label shape.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(teamName)) {
    return err(errorResponse(c, 400, "input-validation-failed",
      "Team name must be lowercase alphanumeric with hyphens, starting and ending with alphanumeric (e.g., 'team-a')"));
  }

  return ok({ teamName, teamLabel });
};

/**
 * Body `{ team, label? }`. The raw token is returned once; the store keeps only
 * its digest (ADR-0113).
 */
export const createCreateTeamHandler = (deps: AdminHandlerDeps) => {
  return async (c: Context): Promise<Response> => {
    const denied = requireAdmin(c);
    if (denied) return denied;

    const request = await parseCreateTeamRequest(c);
    if (!request.ok) return request.error;
    const { teamName, teamLabel } = request.value;

    const rawToken = formatToken(deps.generateRandomBytes());
    const grant: TokenGrant = {
      team: markTeam(teamName),
      label: teamLabel,
      createdAt: deps.clock(),
    };

    const storeResult = await deps.tokenStore.store(teamName, rawToken, grant);
    if (!storeResult.ok) {
      if (storeResult.error.kind === "team-already-exists") {
        return errorResponse(c, 409, "team-already-exists",
          `Team '${teamName}' already has a token. Revoke it first to generate a new one.`);
      }
      return errorResponse(c, 500, "internal-error", "Failed to store team token");
    }

    return c.json({
      ok: true,
      token: rawToken,
      team: teamName,
      label: teamLabel,
    }, 201);
  };
};

/** Never returns tokens: only their digests exist in the store. */
export const createListTeamsHandler = (deps: AdminHandlerDeps) => {
  return async (c: Context): Promise<Response> => {
    const denied = requireAdmin(c);
    if (denied) return denied;

    const teamsResult = await deps.tokenStore.listTeams();
    if (!teamsResult.ok) {
      return errorResponse(c, 500, "internal-error", "Failed to list teams");
    }

    const teams = teamsResult.value;

    return c.json({
      ok: true,
      teams: teams.map((t: TokenGrant) => ({
        team: t.team,
        label: t.label,
        createdAt: t.createdAt,
      })),
      count: teams.length,
    }, 200);
  };
};

/** Idempotent; the team's existing token stops working immediately. */
export const createRevokeTeamHandler = (deps: AdminHandlerDeps) => {
  return async (c: Context): Promise<Response> => {
    const denied = requireAdmin(c);
    if (denied) return denied;

    const team = c.req.param("team") ?? "";
    if (team.trim().length === 0) {
      return errorResponse(c, 400, "input-validation-failed", "Team name is required");
    }

    // The shared rule, so revoke targets the exact key create stored under.
    const teamName = canonicalizeTeamName(team);
    const result = await deps.tokenStore.revoke(teamName);
    if (!result.ok) {
      return errorResponse(c, 500, "internal-error", "Failed to revoke team token");
    }

    return c.json({ ok: true, team: teamName, revoked: true }, 200);
  };
};
