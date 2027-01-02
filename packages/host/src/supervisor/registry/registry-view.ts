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
  /** Every active tenant, in registry order. */
  readonly tenants: () => readonly Tenant[];
  /** The active tenant whose Keycloak client id is unique; shared ids resolve to `undefined`. */
  readonly tenantForClientId: (clientId: string) => Tenant | undefined;
}

interface TenantIndex {
  readonly snap: TenantRegistry;
  readonly byTeam: ReadonlyMap<Team, Tenant>;
  readonly byBot: ReadonlyMap<EntraClientId, Tenant>;
  readonly byClient: ReadonlyMap<string, Tenant | null>;
  readonly all: readonly Tenant[];
}

const indexOf = (snap: TenantRegistry): TenantIndex => {
  const byTeam = new Map<Team, Tenant>();
  const byBot = new Map<EntraClientId, Tenant>();
  const byClient = new Map<string, Tenant | null>();
  const all: Tenant[] = [];
  for (const cfg of activeTenants(snap)) {
    const tenant = markTenant(cfg.id, cfg.team);
    byTeam.set(cfg.team, tenant);
    if (cfg.teamsBotAppId !== undefined) byBot.set(cfg.teamsBotAppId, tenant);
    all.push(tenant);
    const clientId = cfg.keycloakClientMapping.clientId;
    // A shared client id is ambiguous: null marks it so no tenant is guessed by order.
    byClient.set(clientId, byClient.has(clientId) ? null : tenant);
  }
  return { snap, byTeam, byBot, byClient, all };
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
    tenantForClientId: (clientId) => index().byClient.get(clientId) ?? undefined,
    tenants: () => index().all,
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
