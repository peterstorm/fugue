/**
 * Declarative-bootstrap parsers (pure). The supervisor has no team-minting
 * endpoint and `POST /admin/tenants` needs in-cluster reach, so on a locked-down
 * namespace tenants and team tokens seed from mounted files at startup (a
 * ConfigMap and a SealedSecret; ADR-0064). The shell (`run-bootstrap.ts`) owns the
 * reads and the idempotent apply.
 *
 * Fail-closed: a malformed file aborts boot rather than half-seeding. Tenant
 * configs go through the same `parseTenantConfigBody` as the admin HTTP path, so
 * the two cannot drift. Token values are secrets and never appear in an error
 * (keycloak-entra spec NFR-014).
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { tenantId } from "../../domain/tenant.js";
import { markTeam, canonicalizeTeamName, isTeamTokenShape, TOKEN_MIN_LENGTH } from "../../domain/auth.js";
import type { Team, TeamTokenShaped } from "../../domain/auth.js";
import { parseTenantConfigBody } from "../registry/parse-tenant-config.js";
import type { ActiveTenantConfig } from "../registry/tenant-registry.js";

const fileError = (source: string, reason: string): Result<never, HostError> =>
  err({ kind: "config-invalid", message: `bootstrap '${source}': ${reason}` });

/** Same DNS-label shape the admin team-token path enforces (`http/handlers/admin/teams.ts`). */
const TEAM_NAME_REGEX = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * Parse a JSON array of admin-tenants register bodies, each plus a top-level
 * `id`. A bootstrapped tenant is byte-identical to one registered over HTTP, so a
 * re-seed is a no-op (multi-tenant spec SC-009). A duplicate id is ambiguous and
 * rejected rather than resolved last-writer-wins.
 */
export const parseTenantsBootstrap = (
  source: string,
  raw: string,
): Result<readonly ActiveTenantConfig[], HostError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return fileError(source, `not valid JSON (${safeErrorMessage(e)})`);
  }
  if (!Array.isArray(parsed)) {
    return fileError(source, "must be a JSON array of tenant config objects");
  }
  const configs: ActiveTenantConfig[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (typeof entry !== "object" || entry === null) {
      return fileError(source, `entry [${i}] must be a JSON object`);
    }
    const rawId = (entry as Record<string, unknown>).id;
    if (typeof rawId !== "string" || rawId.trim().length === 0) {
      return fileError(source, `entry [${i}] is missing a non-empty string 'id'`);
    }
    const idR = tenantId(rawId.trim());
    if (!idR.ok) return err(idR.error);
    if (seenIds.has(idR.value)) {
      return fileError(source, `duplicate tenant id '${idR.value}' (entry [${i}])`);
    }
    seenIds.add(idR.value);
    const cfgR = parseTenantConfigBody(idR.value, entry);
    if (!cfgR.ok) return err(cfgR.error);
    configs.push(cfgR.value);
  }
  return ok(configs);
};

/**
 * A pre-provided raw team token (sealed once, mounted to both the host and the
 * team's pod), stored by the shell as `POST /admin/teams` would store a minted one.
 */
export interface TeamTokenSeed {
  readonly team: Team;
  readonly token: TeamTokenShaped;
}

/**
 * Parse a JSON object mapping `team → token`. Each token must have the `fug_`
 * shape the inbound auth path pre-filters on; otherwise it would seed yet never
 * resolve, so the mismatch is a loud boot failure instead of a runtime 401. Team
 * names are canonicalized like the admin path; a duplicate after
 * canonicalization is rejected.
 */
export const parseTeamTokensBootstrap = (
  source: string,
  raw: string,
): Result<readonly TeamTokenSeed[], HostError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never interpolate the parser error: a SyntaxError can quote part of a secret
    // token. The char length still tells an empty file from a malformed one
    // (keycloak-entra spec NFR-014).
    return fileError(source, `not valid JSON (${raw.length} chars)`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fileError(source, "must be a JSON object mapping team → token");
  }
  const seeds: TeamTokenSeed[] = [];
  const seenTeams = new Set<string>();
  for (const [rawTeam, value] of Object.entries(parsed as Record<string, unknown>)) {
    const team = canonicalizeTeamName(rawTeam);
    if (!TEAM_NAME_REGEX.test(team)) {
      return fileError(
        source,
        `team '${rawTeam}' is not a valid name (lowercase alphanumeric + hyphens, starting/ending alphanumeric)`,
      );
    }
    if (seenTeams.has(team)) {
      return fileError(source, `duplicate team '${team}'`);
    }
    seenTeams.add(team);
    // Never interpolate the token value; name only the team.
    if (typeof value !== "string") {
      return fileError(source, `team '${team}': token must be a string`);
    }
    if (!isTeamTokenShape(value)) {
      return fileError(
        source,
        `team '${team}': token must have the team-token shape ('fug_' prefix + ≥${TOKEN_MIN_LENGTH} chars) so it resolves via the team-token auth path`,
      );
    }
    seeds.push({ team: markTeam(team), token: value });
  }
  return ok(seeds);
};
