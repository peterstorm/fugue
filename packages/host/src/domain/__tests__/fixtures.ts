/**
 * Shared test fixtures for the host's domain tests: the "parse it or fail the
 * test" helpers every suite otherwise wrote for itself, and credential cache
 * keys built the way the mint path builds them.
 */

import type { Result } from "@fuguejs/framework";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../capability-catalog.js";
import { gateAdmitted } from "../capability-gate.js";
import type { EntraIdentityRef, GatedCapability } from "../capability-authority-contract.js";
import { cacheKeyOf, type EncodedCacheKey } from "../token-cache.js";
import type { CapabilityCatalog, CapabilityResource, EntraClientId, EntraTenantId } from "../run-authority-contract.js";

/** The Ok value, or a thrown test failure naming the error. */
export const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

/** A catalog the test states as valid, parsed by the catalog's one parser. */
export const parsedCatalog = (raw: unknown): CapabilityCatalog => {
  const result = parseCapabilityCatalog(raw);
  if (!result.ok) throw new Error(`fixture catalog refused: ${JSON.stringify(result.error)}`);
  return result.value;
};

/**
 * A gated capability built the way the mint path builds one: a parsed catalog
 * entry stated against `resource`, admitted, then gated against an assignment
 * of just that name and the Dynamics org host.
 */
export const gatedCapability = (name: string, resource: CapabilityResource, dynamicsOrgHost: string): GatedCapability => {
  const scope = parsedCatalog({ [name]: { authority: "app", resource } }).get(name);
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  const decision = gateAdmitted(admittedCapabilityOf(scope), new Set([name]), dynamicsOrgHost);
  if (decision.kind !== "gated") throw new Error(`fixture: '${name}' did not gate`);
  return decision.gated;
};

/*
 * Entra identities as the wiring's resolver builds them from the parsed
 * directory. No builder is exported outside the wiring, so the fixtures brand
 * the values directly (any string, so tests can probe the key encoding).
 */

export const agentIdIdentity = (tenant: string, blueprint: string, identity: string): EntraIdentityRef =>
  ({
    model: "agent-id",
    tenant: tenant as EntraTenantId,
    blueprint: blueprint as EntraClientId,
    identity: identity as EntraClientId,
  }) as EntraIdentityRef;

export const appRegistrationIdentity = (tenant: string, identity: string): EntraIdentityRef =>
  ({ model: "app-registration", tenant: tenant as EntraTenantId, identity: identity as EntraClientId }) as EntraIdentityRef;

const FIXTURE_TENANT = "11111111-1111-4111-8111-111111111111";
const FIXTURE_CAPABILITY = gatedCapability("msgraph:mail.send", "graph", "org.crm4.dynamics.com");

/**
 * An app credential cache key, encoded by `cacheKeyOf`, whose agent identity
 * is `label`: distinct labels give distinct keys, equal labels the same key.
 * For tests of the cache and the cell, whose subject is not the key itself.
 */
export const cacheKeyFor = (label: string): EncodedCacheKey =>
  cacheKeyOf({ mode: "app", identity: appRegistrationIdentity(FIXTURE_TENANT, label), capability: FIXTURE_CAPABILITY });
