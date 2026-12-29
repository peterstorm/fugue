import type { Team } from "../../domain/auth.js";
import type { EntraClientId } from "../../domain/run-authority-contract.js";
import { markTenant } from "../../domain/tenant.js";
import type { Tenant, TenantRegistryView } from "../../domain/tenant.js";
import type { TenantSpawnConfigView } from "../lifecycle/worker-lifecycle-manager.js";
import { activeTenants } from "./tenant-registry.js";
import type { TenantRegistry } from "./tenant-registry.js";

export interface RegistryView extends TenantRegistryView {
  /** The active tenant with this `teamsBotAppId` (ADR-0132). */
  readonly tenantForBot: (appId: EntraClientId) => Tenant | undefined;
}

interface TenantIndex {
  readonly snap: TenantRegistry;
  readonly byTeam: ReadonlyMap<Team, Tenant>;
  readonly byBot: ReadonlyMap<EntraClientId, Tenant>;
}

const indexOf = (snap: TenantRegistry): TenantIndex => {
  const byTeam = new Map<Team, Tenant>();
  const byBot = new Map<EntraClientId, Tenant>();
  for (const cfg of activeTenants(snap)) {
    const tenant = markTenant(cfg.id, cfg.team);
    byTeam.set(cfg.team, tenant);
    if (cfg.teamsBotAppId !== undefined) byBot.set(cfg.teamsBotAppId, tenant);
  }
  return { snap, byTeam, byBot };
};

/**
 * How a request finds its tenant, memoized on the snapshot reference: transitions
 * are immutable, so the per-request lookup is amortized O(1). `markTenant`, the
 * single producer, mints each principal. The registry holds no two active tenants
 * with one team or one bot.
 */
export const createRegistryView = (snapshot: () => TenantRegistry): RegistryView => {
  let cached: TenantIndex | undefined;
  const index = (): TenantIndex => {
    const snap = snapshot();
    return cached?.snap === snap ? cached : (cached = indexOf(snap));
  };
  return {
    tenantForTeam: (team) => index().byTeam.get(team),
    tenantForBot: (appId) => index().byBot.get(appId),
  };
};

/** What a tenant's next worker is started with (AD-5). */
export const createSpawnConfigView = (snapshot: () => TenantRegistry): TenantSpawnConfigView => ({
  spawnConfigFor: (tenant) => {
    const cfg = snapshot().entries.get(tenant);
    if (cfg === undefined || cfg.status !== "active") return undefined;
    return {
      secretsRef: cfg.secretsRef,
      eagerPin: cfg.eagerPin,
      maxQueuedRuns: cfg.admission.maxQueuedRuns,
      dagsRoot: cfg.dagsRoot,
      teamsBotAppId: cfg.teamsBotAppId,
    };
  },
  activeTenantIds: () => activeTenants(snapshot()).map((cfg) => cfg.id),
});
