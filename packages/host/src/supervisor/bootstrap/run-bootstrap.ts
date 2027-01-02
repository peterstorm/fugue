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
import type { Team } from "../../domain/auth.js";
import type { TenantId } from "../../domain/tenant.js";
import type { TokenStorePort, LogPort } from "../../ports.js";
import { seedTeamTokenIntoStore } from "../../adapters/team-token-bootstrap.js";
import { resolveBootstrapText } from "../../adapters/bootstrap-text.js";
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

/**
 * Not a cross-store transaction: if the tenant write fails after the platform
 * write, the next idempotent boot completes the pair.
 */
const reconcileTeamToken = async (
  deps: BootstrapDeps,
  seed: TeamTokenSeed,
  owningTenant: TenantId,
): Promise<Result<void, HostError>> => {
  const platform = await seedTeamTokenIntoStore(deps.platformTokenStore, seed, deps.now, deps.logger);
  if (!platform.ok) return err(platform.error);
  return seedTeamTokenIntoStore(deps.tenantTokenStore(owningTenant), seed, deps.now, deps.logger);
};

export const runBootstrap = async (
  deps: BootstrapDeps,
  inputs: BootstrapInputs,
): Promise<Result<BootstrapSummary, HostError>> => {
  const tenantSrc = resolveBootstrapText("TENANTS_BOOTSTRAP", inputs.tenantsPath, inputs.tenantsInline, deps.readFile);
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

  const tokenSrc = resolveBootstrapText("TEAM_TOKENS_BOOTSTRAP", inputs.teamTokensPath, inputs.teamTokensInline, deps.readFile);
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
