/**
 * Tenant domain — the hard-branded security principal the supervisor resolves
 * an authenticated identity to at the request boundary, before any tenant work
 * is dispatched (FR-002).
 *
 * `Tenant` extends the identity→team auth model (`domain/auth.ts`): an
 * `AuthIdentity` arrives at the boundary and `resolveTenant` maps it to the
 * registered `Tenant` it owns, which scopes routing, the `fugue:<tenant>:*`
 * keyspace, and the per-tenant Redis ACL (ADR-0067). Tenant isolation for DAG
 * execution is structural: each caller is routed to its own tenant's worker,
 * and a worker serves exactly one tenant (FR-003, US3).
 *
 * Security — non-leakage (FR-040, FR-041, SC-012): an identity mapping to no
 * registered tenant resolves to one uniform `tenant-unknown` error carrying no
 * tenant id, so a caller cannot probe the existence of other tenants.
 */

import { match } from "ts-pattern";
import type { AuthIdentity, Team } from "./auth.js";
import type { HostError } from "./host-error.js";
import { tenantUnknown, internalInvariantViolated } from "./host-error.js";
import {
  TENANT_ID_REGEX,
  isReservedTenantId,
  type TenantId,
} from "./tenant-id.js";
import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";

export type { TenantId, TenantIdParseError } from "./tenant-id.js";
export {
  tenantId,
  TENANT_ID_REGEX,
  RESERVED_TENANT_IDS,
  isReservedTenantId,
} from "./tenant-id.js";

// ── Branded types ───────────────────────────────────────────────────────────

declare const __tenantBrand: unique symbol;
declare const __secretsRefBrand: unique symbol;

/**
 * The registered tenant principal. Hard-branded: only `markTenant` produces it,
 * at registry construction, once per registered tenant (FR-002, FR-003).
 * `resolveTenant` consumes principals; it never mints them. `team` is the owning
 * team `canAccessDag` keys on.
 */
export type Tenant = {
  readonly id: TenantId;
  readonly team: Team;
} & { readonly [__tenantBrand]: void };

/**
 * An opaque reference to a tenant's secrets, not the secrets themselves (AD-6,
 * FR-005/FR-006, SC-002). Only the worker can dereference it; the brand keeps
 * "reference" and "secret" disjoint, the structural half of "the supervisor
 * never holds a secret".
 */
export type SecretsRef = string & { readonly [__secretsRefBrand]: void };

// ── Registry view (injected, read-only) ─────────────────────────────────────

/**
 * The read-only projection of the tenant registry that resolution needs.
 * `tenantForTeam` returns `undefined` for an unknown team (fail-closed).
 *
 * Contract for implementations:
 *   - Resolve against own properties only (as `agentClientIdForDag` does): a
 *     team string is caller-influenced, and a crafted team like `toString` must
 *     never resolve via a prototype key.
 *   - Every returned `Tenant` was produced by `markTenant`.
 */
export interface TenantRegistryView {
  readonly tenantForTeam: (team: Team) => Tenant | undefined;
  /**
   * Every active tenant, for a signed-in user whose `teams` claim may name
   * several. Optional so narrow fakes need only what they exercise; absent means
   * a user resolves only by client id or run target.
   */
  readonly tenants?: () => readonly Tenant[];
  /**
   * The active tenant whose Keycloak client id (`keycloakClientMapping.clientId`)
   * is `clientId`, when exactly one owns it. Shared client ids resolve to
   * `undefined` (fail-closed: never pick one of two tenants by iteration order).
   */
  readonly tenantForClientId?: (clientId: string) => Tenant | undefined;
}

// ── Smart constructors ──────────────────────────────────────────────────────

/**
 * @internal The single producer of `Tenant`, called at registry construction.
 *
 * Re-asserts the `tenantId()` checks: a branded id failing them means a
 * producer bypassed the smart constructor with a cast — an internal invariant
 * violation, so it throws. A malformed id could otherwise widen its own
 * `fugue:<tenant>:*` key / ACL namespace.
 */
export const markTenant = (id: TenantId, team: Team): Tenant => {
  if (!TENANT_ID_REGEX.test(id) || isReservedTenantId(id)) {
    // Rendered as a generic 500; the forged id stays in `context` for the server log.
    throw internalInvariantViolated(
      `markTenant called with an invalid TenantId (regex-violating or a reserved control-plane namespace) — a producer bypassed the tenantId() smart constructor with a cast`,
      { id, team },
    );
  }
  return { id, team } as Tenant;
};

/**
 * @internal Brand an opaque secrets reference. Branding does not grant authority
 * to dereference it; that lives in the worker's `SecretsSource` (AD-6).
 *
 * Throws on a blank ref: boundaries parsing untrusted input must reject blank
 * before branding (→ `tenant-config-invalid` 400), so a blank here is a
 * producer defect.
 */
export const markSecretsRef = (ref: string): SecretsRef => {
  if (ref.trim() === "") {
    throw internalInvariantViolated(
      "markSecretsRef called with a blank reference — a producer bypassed the non-empty parse at the registration/worker boundary",
      { refLength: ref.length },
    );
  }
  return ref as SecretsRef;
};

// ── Resolution (pure boundary parse) ────────────────────────────────────────

/**
 * The owning team a team identity claims. `admin` is a platform principal acting
 * through the admin API; a `user` is resolved separately because one user may
 * belong to several teams.
 */
const owningTeamForIdentity = (identity: AuthIdentity): Team | undefined =>
  match(identity)
    .with({ kind: "admin" }, () => undefined)
    .with({ kind: "team" }, (t) => t.team)
    .with({ kind: "user" }, () => undefined)
    .exhaustive();

/**
 * A signed-in user's tenant, when the run's owning tenant is known: the run
 * target wins over client id and team ambiguity, but only when the tenant is
 * still active and the user's `teams` claim admits its team.
 */
const userTenantForTarget = (
  identity: Extract<AuthIdentity, { kind: "user" }>,
  registry: TenantRegistryView,
  target: Tenant,
): Tenant | undefined => {
  const active = registry.tenantForTeam(target.team);
  return active !== undefined && active.id === target.id && identity.canRunDag(active.team) ? active : undefined;
};

/** A user's tenant by its frontend client id, when one tenant owns that id and the user may run its team's DAGs. */
const userTenantForClient = (
  identity: Extract<AuthIdentity, { kind: "user" }>,
  registry: TenantRegistryView,
): Tenant | undefined => {
  const tenant = registry.tenantForClientId?.(identity.azp);
  return tenant !== undefined && identity.canRunDag(tenant.team) ? tenant : undefined;
};

/** A user's tenant when exactly one active tenant's team is admitted by the user's claims; several is ambiguous. */
const userTenantForUniqueTeam = (
  identity: Extract<AuthIdentity, { kind: "user" }>,
  registry: TenantRegistryView,
): Tenant | undefined => {
  const matched = (registry.tenants?.() ?? []).filter((tenant) => identity.canRunDag(tenant.team));
  return matched.length === 1 ? matched[0] : undefined;
};

/**
 * Resolve an identity to its registered `Tenant` (FR-002, FR-003, US3): a pure
 * lookup of an already-branded principal. No owning team and an unregistered
 * team yield the same `tenant-unknown`, so "no such tenant" and "not your
 * tenant" are indistinguishable (FR-040).
 *
 * A signed-in user resolves from the run's target when the supervisor looked it
 * up (`target`), then by a unique tenant frontend client (`azp`), then by a
 * unique matching team in the `teams` claim. No match and several matching
 * tenants both fail closed as `tenant-unknown`.
 */
export const resolveTenant = (
  identity: AuthIdentity,
  registry: TenantRegistryView,
  target?: Tenant,
): Result<Tenant, HostError> => {
  const team = owningTeamForIdentity(identity);
  if (team !== undefined) {
    const tenant = registry.tenantForTeam(team);
    return tenant === undefined ? err(tenantUnknown()) : ok(tenant);
  }
  if (identity.kind !== "user") return err(tenantUnknown());
  if (target !== undefined) {
    const tenant = userTenantForTarget(identity, registry, target);
    return tenant === undefined ? err(tenantUnknown()) : ok(tenant);
  }
  const tenant = userTenantForClient(identity, registry) ?? userTenantForUniqueTeam(identity, registry);
  return tenant === undefined ? err(tenantUnknown()) : ok(tenant);
};
