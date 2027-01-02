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
import { parseTenantConfigBody } from "../registry/parse-tenant-config.js";
import type { ActiveTenantConfig } from "../registry/tenant-registry.js";

export { parseTeamTokensBootstrap } from "../../domain/team-token-seed.js";
export type { TeamTokenSeed } from "../../domain/team-token-seed.js";

const fileError = (source: string, reason: string): Result<never, HostError> =>
  err({ kind: "config-invalid", message: `bootstrap '${source}': ${reason}` });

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
