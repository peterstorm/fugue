/**
 * Tenant registry: the pure core (multi-tenant spec FR-024, FR-027, SC-009). It
 * holds per-tenant config only (a secrets reference, never a value; AD-6) and
 * every transition returns a new immutable registry; `redis-registry-adapter.ts`
 * owns persistence.
 *
 * A config is `active` or `deregistered` (with `deregisteredAt`), so an active
 * tombstone is unrepresentable. `lookup` fails closed (multi-tenant spec FR-022):
 * an unknown or deregistered tenant is `tenant-unknown`, never a guessed config.
 * `register`/`deregister` are idempotent: an identical repeat yields a
 * structurally identical registry and never bumps `deregisteredAt`.
 */

import { posix } from "node:path";
import { match } from "ts-pattern";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { tenantUnknown, tenantConfigInvalid } from "../../domain/host-error.js";
import type { TenantId, SecretsRef } from "../../domain/tenant.js";
import type { Team } from "../../domain/auth.js";
import type { EntraClientId } from "../../domain/run-authority-contract.js";

const VALIDATED_TENANT_CONFIG: unique symbol = Symbol("ValidatedTenantConfig");
type ValidatedTenantConfig = {
  readonly [VALIDATED_TENANT_CONFIG]: true;
};

/** Mirrors the `AGENT_CLIENT_MAP` config shape, scoped per tenant. */
interface KeycloakClientMapping {
  readonly realm: string;
  /** The supervisor-facing OIDC client id for resolving this tenant's identities. */
  readonly clientId: string;
  /** `dagId → agent client id` for downstream token minting. */
  readonly agentClientIdsByDag: Readonly<Record<string, string>>;
}

/** Non-negative integers once parsed; enforced elsewhere (multi-tenant spec FR-041 / SC-012). */
interface TenantLimits {
  readonly maxConcurrentRuns: number;
  readonly maxQueuedRuns: number;
}

/**
 * `secretsRef` is a reference only; the worker dereferences it (AD-6,
 * multi-tenant spec FR-005), so a registry entry can never hold a secret.
 */
export interface TenantConfigBase {
  readonly id: TenantId;
  readonly team: Team;
  readonly keycloakClientMapping: KeycloakClientMapping;
  readonly fsRoot: string;
  /**
   * The worker's `DAGS_LOCAL_PATH` (multi-tenant spec FR-002): the at-rest
   * DAG-isolation boundary (ADR-0061 / team-security-and-capabilities.md §2). Each
   * team's DAG image is staged into its own subdir, so a worker sees only its
   * team's code.
   */
  readonly dagsRoot: string;
  readonly secretsRef: SecretsRef;
  readonly admission: TenantLimits;
  readonly eagerPin: boolean;
  /**
   * The app id of the tenant's own Teams bot (ADR-0132), which is how a click in
   * Teams finds the tenant. Not a secret; the bot's credential is, and stays in `secretsRef`.
   */
  readonly teamsBotAppId?: EntraClientId;
}

export type ActiveTenantConfig = TenantConfigBase & ValidatedTenantConfig & {
  readonly status: "active";
};

/**
 * Retained so new runs are refused while in-flight work drains; the grace-window
 * purge reclaims it later.
 */
export type DeregisteredTenantConfig = TenantConfigBase & ValidatedTenantConfig & {
  readonly status: "deregistered";
  readonly deregisteredAt: number;
};

export type TenantConfig = ActiveTenantConfig | DeregisteredTenantConfig;

/** Entries include retained tombstones; `lookup` hides them. */
export interface TenantRegistry {
  readonly entries: ReadonlyMap<TenantId, TenantConfig>;
}

const snapshotTenantConfig = (config: TenantConfig): TenantConfig => {
  if (
    Object.isFrozen(config) &&
    Object.isFrozen(config.admission) &&
    Object.isFrozen(config.keycloakClientMapping) &&
    Object.isFrozen(config.keycloakClientMapping.agentClientIdsByDag)
  ) {
    return config;
  }
  return Object.freeze({
    ...config,
    admission: Object.freeze({ ...config.admission }),
    keycloakClientMapping: Object.freeze({
      ...config.keycloakClientMapping,
      agentClientIdsByDag: Object.freeze({
        ...config.keycloakClientMapping.agentClientIdsByDag,
      }),
    }),
  });
};

/**
 * A frozen facade with no runtime mutation methods, so a cast cannot bypass the
 * transitions or the ownership invariant (`ownedByAnother`).
 */
const registryWithEntries = (
  entries: ReadonlyMap<TenantId, TenantConfig> = new Map(),
): TenantRegistry => {
  const snapshot = new Map(
    Array.from(entries, ([id, config]) => [id, snapshotTenantConfig(config)] as const),
  );
  let view: ReadonlyMap<TenantId, TenantConfig>;
  const facade = {
    get size(): number { return snapshot.size; },
    get: (key: TenantId): TenantConfig | undefined => snapshot.get(key),
    has: (key: TenantId): boolean => snapshot.has(key),
    entries: (): MapIterator<[TenantId, TenantConfig]> => snapshot.entries(),
    keys: (): MapIterator<TenantId> => snapshot.keys(),
    values: (): MapIterator<TenantConfig> => snapshot.values(),
    [Symbol.iterator]: (): MapIterator<[TenantId, TenantConfig]> => snapshot[Symbol.iterator](),
    forEach(
      callback: (value: TenantConfig, key: TenantId, map: ReadonlyMap<TenantId, TenantConfig>) => void,
      thisArg?: unknown,
    ): void {
      for (const [key, value] of snapshot) callback.call(thisArg, value, key, view);
    },
  } satisfies ReadonlyMap<TenantId, TenantConfig>;
  view = Object.freeze(facade);
  return Object.freeze({ entries: view });
};

export const emptyRegistry = (): TenantRegistry => registryWithEntries();

interface Ownership {
  readonly owner: TenantId;
  /** What it owns, in words. */
  readonly owned: string;
}

/**
 * What a request is routed by belongs to one active tenant: its team (ADR-0064/0068,
 * a team token) and its Teams bot (ADR-0132, a click). Shared, the route would
 * depend on registry order. The first of `others` that owns one of `cfg`'s.
 */
const ownedByAnother = (cfg: ActiveTenantConfig, others: readonly ActiveTenantConfig[]): Ownership | undefined => {
  for (const { id: owner, team, teamsBotAppId } of others) {
    if (owner === cfg.id) continue;
    if (team === cfg.team) return { owner, owned: `team '${team}'` };
    if (teamsBotAppId !== undefined && teamsBotAppId === cfg.teamsBotAppId) return { owner, owned: `Teams bot '${teamsBotAppId}'` };
  }
  return undefined;
};

/**
 * Duplicate ids are last-writer-wins; two active tenants owning one team or one
 * bot is refused, so the routing invariant holds by construction, not only on
 * live mutations.
 */
export const registryOf = (
  seed: readonly TenantConfig[] = [],
): Result<TenantRegistry, HostError> => {
  const entries = new Map<TenantId, TenantConfig>();
  for (const cfg of seed) entries.set(cfg.id, cfg);

  const active: ActiveTenantConfig[] = [];
  for (const cfg of entries.values()) {
    if (cfg.status === "deregistered") continue;
    const taken = ownedByAnother(cfg, active);
    if (taken !== undefined) {
      return err({
        kind: "config-invalid",
        message: `persisted tenant registry assigns ${taken.owned} to active tenants '${taken.owner}' and '${cfg.id}'`,
      });
    }
    active.push(cfg);
  }

  return ok(registryWithEntries(entries));
};

/**
 * `fsRoot` is recursively deleted on purge and `dagsRoot` is code-loading
 * authority, so each must be the tenant's own platform root or a descendant.
 * `posix.normalize(path) === path` rejects aliases (`..`, `.`, `//`) before the
 * prefix check.
 */
const isTenantOwnedPath = (
  path: string,
  platformRoot: "/srv" | "/dags",
  id: TenantId,
): boolean => {
  if (path.includes("\0") || posix.normalize(path) !== path) return false;
  const tenantRoot = `${platformRoot}/${id}`;
  return path === tenantRoot || path.startsWith(`${tenantRoot}/`);
};

export type TenantConfigFault =
  | { readonly kind: "empty-team" }
  | { readonly kind: "empty-fs-root" }
  | { readonly kind: "fs-root-not-tenant-owned" }
  | { readonly kind: "empty-dags-root" }
  | { readonly kind: "dags-root-not-tenant-owned" }
  | { readonly kind: "empty-keycloak-client" }
  | { readonly kind: "empty-agent-client-id"; readonly dagId: string }
  | { readonly kind: "invalid-admission-limits" };

type Parsed<T> = Result<T, TenantConfigFault>;

const parseOwnedRoot = (
  path: string,
  platformRoot: "/srv" | "/dags",
  id: TenantId,
  faults: { readonly empty: TenantConfigFault; readonly notOwned: TenantConfigFault },
): Parsed<string> => {
  if (path.length === 0) return err(faults.empty);
  return isTenantOwnedPath(path, platformRoot, id) ? ok(path) : err(faults.notOwned);
};

/** The same non-empty invariant the env-side `AGENT_CLIENT_MAP` enforces; returns a detached copy. */
const parseKeycloakClientMapping = (mapping: KeycloakClientMapping): Parsed<KeycloakClientMapping> => {
  if (mapping.realm.length === 0 || mapping.clientId.length === 0) {
    return err({ kind: "empty-keycloak-client" });
  }
  for (const [dagId, clientId] of Object.entries(mapping.agentClientIdsByDag)) {
    if (clientId.length === 0) return err({ kind: "empty-agent-client-id", dagId });
  }
  return ok({
    realm: mapping.realm,
    clientId: mapping.clientId,
    agentClientIdsByDag: { ...mapping.agentClientIdsByDag },
  });
};

const isCount = (n: number): boolean => Number.isInteger(n) && n >= 0;

const parseTenantLimits = ({ maxConcurrentRuns, maxQueuedRuns }: TenantLimits): Parsed<TenantLimits> =>
  isCount(maxConcurrentRuns) && isCount(maxQueuedRuns)
    ? ok({ maxConcurrentRuns, maxQueuedRuns })
    : err({ kind: "invalid-admission-limits" });

/** Fields are parsed in a fixed order, so the reported fault is deterministic. */
export const parseTenantConfig = (input: TenantConfigBase): Parsed<ActiveTenantConfig> => {
  if (input.team.length === 0) return err({ kind: "empty-team" });
  const fsRoot = parseOwnedRoot(input.fsRoot, "/srv", input.id, {
    empty: { kind: "empty-fs-root" },
    notOwned: { kind: "fs-root-not-tenant-owned" },
  });
  if (!fsRoot.ok) return fsRoot;
  const dagsRoot = parseOwnedRoot(input.dagsRoot, "/dags", input.id, {
    empty: { kind: "empty-dags-root" },
    notOwned: { kind: "dags-root-not-tenant-owned" },
  });
  if (!dagsRoot.ok) return dagsRoot;
  const keycloakClientMapping = parseKeycloakClientMapping(input.keycloakClientMapping);
  if (!keycloakClientMapping.ok) return keycloakClientMapping;
  const admission = parseTenantLimits(input.admission);
  if (!admission.ok) return admission;
  return ok({
    [VALIDATED_TENANT_CONFIG]: true,
    status: "active",
    id: input.id,
    team: input.team,
    keycloakClientMapping: keycloakClientMapping.value,
    fsRoot: fsRoot.value,
    dagsRoot: dagsRoot.value,
    secretsRef: input.secretsRef,
    admission: admission.value,
    eagerPin: input.eagerPin,
    ...(input.teamsBotAppId !== undefined ? { teamsBotAppId: input.teamsBotAppId } : {}),
  });
};

export const describeTenantConfigFault = (fault: TenantConfigFault, id: TenantId): string =>
  match(fault)
    .with({ kind: "empty-team" }, () => "team must be non-empty")
    .with({ kind: "empty-fs-root" }, () => "fsRoot must be non-empty")
    .with({ kind: "fs-root-not-tenant-owned" }, () => `fsRoot must be '/srv/${id}' or a canonical descendant`)
    .with({ kind: "empty-dags-root" }, () => "dagsRoot must be non-empty")
    .with({ kind: "dags-root-not-tenant-owned" }, () => `dagsRoot must be '/dags/${id}' or a canonical descendant`)
    .with({ kind: "empty-keycloak-client" }, () => "keycloak realm and clientId must be non-empty")
    .with({ kind: "empty-agent-client-id" }, ({ dagId }) => `agentClientIdsByDag['${dagId}'] must be a non-empty client id`)
    .with({ kind: "invalid-admission-limits" }, () => "admission limits must be non-negative integers")
    .exhaustive();

/** `parseTenantConfig` in `HostError` terms: a fault is `config-invalid` naming the tenant. */
export const tenantConfig = (input: TenantConfigBase): Result<ActiveTenantConfig, HostError> => {
  const parsed = parseTenantConfig(input);
  return parsed.ok
    ? parsed
    : err({ kind: "config-invalid", message: `tenant '${input.id}': ${describeTenantConfigFault(parsed.error, input.id)}` });
};

const sameLifecycle = (a: TenantConfig, b: TenantConfig): boolean =>
  match<[TenantConfig, TenantConfig]>([a, b])
    .with([{ status: "active" }, { status: "active" }], () => true)
    .with(
      [{ status: "deregistered" }, { status: "deregistered" }],
      ([left, right]) => left.deregisteredAt === right.deregisteredAt,
    )
    .otherwise(() => false);

/** Drives `register`/`reconfigure` idempotency (multi-tenant spec FR-027 / SC-009). */
const configEquals = (a: TenantConfig, b: TenantConfig): boolean =>
  sameLifecycle(a, b) &&
  a.id === b.id &&
  a.team === b.team &&
  a.fsRoot === b.fsRoot &&
  a.dagsRoot === b.dagsRoot &&
  a.secretsRef === b.secretsRef &&
  a.eagerPin === b.eagerPin &&
  a.teamsBotAppId === b.teamsBotAppId &&
  a.admission.maxConcurrentRuns === b.admission.maxConcurrentRuns &&
  a.admission.maxQueuedRuns === b.admission.maxQueuedRuns &&
  a.keycloakClientMapping.realm === b.keycloakClientMapping.realm &&
  a.keycloakClientMapping.clientId === b.keycloakClientMapping.clientId &&
  agentMapEquals(a.keycloakClientMapping.agentClientIdsByDag, b.keycloakClientMapping.agentClientIdsByDag);

const agentMapEquals = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean => {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
};

const withEntry = (registry: TenantRegistry, cfg: TenantConfig): TenantRegistry => {
  const next = new Map(registry.entries);
  next.set(cfg.id, cfg);
  return registryWithEntries(next);
};

/** Absent removal is an idempotent no-op. */
export const removeRetainedEntry = (
  registry: TenantRegistry,
  id: TenantId,
): TenantRegistry => {
  if (!registry.entries.has(id)) return registry;
  const next = new Map(registry.entries);
  next.delete(id);
  return registryWithEntries(next);
};

/** Only active owners count. A conflict is a caller error (`tenant-config-invalid`, 400). */
const ownershipConflict = (registry: TenantRegistry, cfg: ActiveTenantConfig): HostError | undefined => {
  const taken = ownedByAnother(cfg, activeTenants(registry));
  return taken === undefined
    ? undefined
    : tenantConfigInvalid(`tenant '${cfg.id}': ${taken.owned} is already owned by active tenant '${taken.owner}'`);
};

/**
 * An identical config returns the same reference (multi-tenant spec SC-009).
 * Registering a deregistered tenant revives it. `now` is unused (signature
 * symmetry).
 */
export const register = (
  registry: TenantRegistry,
  cfg: ActiveTenantConfig,
  _now: number,
): Result<TenantRegistry, HostError> => {
  const existing = registry.entries.get(cfg.id);
  if (existing !== undefined && configEquals(existing, cfg)) {
    return ok(registry);
  }
  const conflict = ownershipConflict(registry, cfg);
  return conflict !== undefined ? err(conflict) : ok(withEntry(registry, cfg));
};

/**
 * Tombstones and retains the entry. Absent or already deregistered is a no-op
 * success that keeps the original `deregisteredAt`, so a retry never bumps the
 * grace-window clock (multi-tenant spec SC-009).
 */
export const deregister = (
  registry: TenantRegistry,
  id: TenantId,
  now: number,
): Result<TenantRegistry, HostError> => {
  const existing = registry.entries.get(id);
  if (existing === undefined) return ok(registry);
  return match(existing)
    .returnType<Result<TenantRegistry, HostError>>()
    .with({ status: "deregistered" }, () => ok(registry))
    .with({ status: "active" }, (active) => {
      const tombstoned: DeregisteredTenantConfig = {
        ...active,
        status: "deregistered",
        deregisteredAt: now,
      };
      return ok(withEntry(registry, tombstoned));
    })
    .exhaustive();
};

/**
 * Takes effect on the tenant's next worker spawn (AD-5). An unknown or
 * deregistered tenant is `tenant-unknown`: reconfigure never resurrects.
 */
export const reconfigure = (
  registry: TenantRegistry,
  cfg: ActiveTenantConfig,
  _now: number,
): Result<TenantRegistry, HostError> => {
  const existing = registry.entries.get(cfg.id);
  if (existing === undefined) return err(tenantUnknown());
  return match(existing)
    .returnType<Result<TenantRegistry, HostError>>()
    .with({ status: "deregistered" }, () => err(tenantUnknown()))
    .with({ status: "active" }, (active) => {
      if (configEquals(active, cfg)) return ok(registry);
      const conflict = ownershipConflict(registry, cfg);
      return conflict !== undefined ? err(conflict) : ok(withEntry(registry, cfg));
    })
    .exhaustive();
};

/** A deregistered tenant resolves as unknown (multi-tenant spec FR-022). */
export const lookup = (
  registry: TenantRegistry,
  id: TenantId,
): Result<ActiveTenantConfig, HostError> => {
  const cfg = registry.entries.get(id);
  if (cfg === undefined) return err(tenantUnknown());
  return match(cfg)
    .returnType<Result<ActiveTenantConfig, HostError>>()
    .with({ status: "active" }, (active) => ok(active))
    .with({ status: "deregistered" }, () => err(tenantUnknown()))
    .exhaustive();
};

export const activeTenants = (registry: TenantRegistry): readonly ActiveTenantConfig[] =>
  Array.from(registry.entries.values()).filter(
    (c): c is ActiveTenantConfig => c.status === "active",
  );
