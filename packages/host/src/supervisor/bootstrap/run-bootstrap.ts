/**
 * Declarative bootstrap shell: reads the mounted files and applies them
 * idempotently, so every boot converges (see `parse-bootstrap.ts` for why).
 * Tenants go through `registry.register` (an unchanged config is a no-op,
 * multi-tenant spec SC-009); team tokens reconcile against the stores.
 *
 * Fail-closed: any error is a Left and `main-supervisor.ts` exits non-zero rather
 * than serve a half-seeded host. Tenants are applied before tokens so every
 * token's team can be checked against an active tenant. A token value never
 * reaches a log or error (keycloak-entra spec NFR-014).
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { Team, TokenGrant } from "../../domain/auth.js";
import type { TenantId } from "../../domain/tenant.js";
import type { TokenStorePort, LogPort } from "../../ports.js";
import type { RedisTenantRegistry } from "../registry/redis-registry-adapter.js";
import { activeTenants } from "../registry/tenant-registry.js";
import { parseTenantsBootstrap, parseTeamTokensBootstrap } from "./parse-bootstrap.js";
import type { TeamTokenSeed } from "./parse-bootstrap.js";

/**
 * A mounted `*Path` takes precedence over the inline JSON (a dev/test
 * convenience). With none set, bootstrap is a no-op.
 */
export interface BootstrapInputs {
  readonly tenantsPath?: string;
  readonly tenantsInline?: string;
  readonly teamTokensPath?: string;
  readonly teamTokensInline?: string;
}

export interface BootstrapDeps {
  /** `snapshot` maps token teams → owning tenant. */
  readonly registry: Pick<RedisTenantRegistry, "register" | "snapshot">;
  /** Where supervisor routing resolves a team token; unseeded, the supervisor 401s before proxying. */
  readonly platformTokenStore: TokenStorePort;
  /**
   * The tenant's own store, which its worker re-authenticates against. Until the
   * two keyings are reconciled, a bootstrapped token is written to both stores.
   */
  readonly tenantTokenStore: (tenant: TenantId) => TokenStorePort;
  readonly now: () => number;
  readonly readFile: (path: string) => Result<string, HostError>;
  readonly logger?: LogPort;
}

interface BootstrapSummary {
  readonly tenantsApplied: number;
  readonly teamTokensApplied: number;
}

const resolveSource = (
  deps: BootstrapDeps,
  kind: string,
  filePath: string | undefined,
  inline: string | undefined,
): Result<{ source: string; raw: string } | undefined, HostError> => {
  if (filePath !== undefined && filePath.trim().length > 0) {
    const read = deps.readFile(filePath);
    if (!read.ok) return err(read.error);
    return ok({ source: filePath, raw: read.value });
  }
  if (inline !== undefined && inline.trim().length > 0) {
    return ok({ source: `${kind} (inline)`, raw: inline });
  }
  return ok(undefined);
};

/**
 *   - token resolves to the same team → no-op (a record under an older digest
 *     moves to the active one on this lookup, ADR-0113);
 *   - token resolves to a different team → reused across teams: fail closed;
 *   - token unknown, team taken (rotation) → revoke the stale token, then store.
 */
const reconcileInto = async (
  store: TokenStorePort,
  seed: TeamTokenSeed,
  now: () => number,
  logger?: LogPort,
): Promise<Result<void, HostError>> => {
  const existing = await store.resolve(seed.token);
  if (!existing.ok) return err(existing.error);
  if (existing.value !== null) {
    if (existing.value.team === seed.team) return ok(undefined); // identical → no-op
    return err({
      kind: "config-invalid",
      message: `bootstrap team-token: the token provided for team '${seed.team}' is already in use by team '${existing.value.team}' (a token must be unique per team)`,
    });
  }
  const grant: TokenGrant = {
    team: seed.team,
    label: `${seed.team} token (bootstrap)`,
    createdAt: now(),
  };
  const stored = await store.store(seed.team, seed.token, grant);
  if (stored.ok) return ok(undefined);
  if (stored.error.kind === "team-already-exists") {
    // Boot is single-threaded, so revoke→store has no concurrent writer to race.
    logger?.info("[bootstrap] rotating team token (team already had a different token)", { team: seed.team });
    const revoked = await store.revoke(seed.team);
    if (!revoked.ok) return err(revoked.error);
    return store.store(seed.team, seed.token, grant);
  }
  return err(stored.error);
};

/**
 * Not a cross-store transaction: if the tenant write fails after the platform
 * write, the next idempotent boot completes the pair.
 */
const reconcileTeamToken = async (
  deps: BootstrapDeps,
  seed: TeamTokenSeed,
  owningTenant: TenantId,
): Promise<Result<void, HostError>> => {
  const platform = await reconcileInto(deps.platformTokenStore, seed, deps.now, deps.logger);
  if (!platform.ok) return err(platform.error);
  return reconcileInto(deps.tenantTokenStore(owningTenant), seed, deps.now, deps.logger);
};

export const runBootstrap = async (
  deps: BootstrapDeps,
  inputs: BootstrapInputs,
): Promise<Result<BootstrapSummary, HostError>> => {
  const tenantSrc = resolveSource(deps, "TENANTS_BOOTSTRAP", inputs.tenantsPath, inputs.tenantsInline);
  if (!tenantSrc.ok) return err(tenantSrc.error);
  let tenantsApplied = 0;
  if (tenantSrc.value !== undefined) {
    const configsR = parseTenantsBootstrap(tenantSrc.value.source, tenantSrc.value.raw);
    if (!configsR.ok) return err(configsR.error);
    for (const cfg of configsR.value) {
      const reg = await deps.registry.register(cfg, deps.now());
      if (!reg.ok) return err(reg.error);
      tenantsApplied++;
    }
    deps.logger?.info("[bootstrap] tenants seeded", { count: tenantsApplied, source: tenantSrc.value.source });
  }

  const tokenSrc = resolveSource(deps, "TEAM_TOKENS_BOOTSTRAP", inputs.teamTokensPath, inputs.teamTokensInline);
  if (!tokenSrc.ok) return err(tokenSrc.error);
  let teamTokensApplied = 0;
  if (tokenSrc.value !== undefined) {
    const seedsR = parseTeamTokensBootstrap(tokenSrc.value.source, tokenSrc.value.raw);
    if (!seedsR.ok) return err(seedsR.error);

    // Team → tenant is 1:1 (ADR-0064/0068). A token for a team no active tenant
    // owns fails closed at boot rather than 403 at runtime.
    const tenantByTeam = new Map<Team, TenantId>();
    for (const t of activeTenants(deps.registry.snapshot())) {
      if (!tenantByTeam.has(t.team)) tenantByTeam.set(t.team, t.id);
    }
    for (const seed of seedsR.value) {
      if (!tenantByTeam.has(seed.team)) {
        return err({
          kind: "config-invalid",
          message: `bootstrap team-token: team '${seed.team}' has a token but no active tenant owns it — register the tenant (TENANTS_BOOTSTRAP) for this team`,
        });
      }
    }

    for (const seed of seedsR.value) {
      const owner = tenantByTeam.get(seed.team) as TenantId; // checked present above
      const reconciled = await reconcileTeamToken(deps, seed, owner);
      if (!reconciled.ok) return err(reconciled.error);
      teamTokensApplied++;
    }
    deps.logger?.info("[bootstrap] team tokens seeded", { count: teamTokensApplied, source: tokenSrc.value.source });
  }

  return ok({ tenantsApplied, teamTokensApplied });
};
