/**
 * Shared test fixtures for the host's domain tests: the "parse it or fail the
 * test" helpers every suite otherwise wrote for itself, the minimal host env
 * and its parse, Entra, agent-client and realm-subject ids minted by the
 * production parsers, and credential cache keys built the way the mint path
 * builds them.
 */

import type { Result } from "@fuguejs/framework";
import { parseAgentClientId, type AgentClientId } from "../auth.js";
import { admittedCapabilityOf, delegableOf, parseCapabilityCatalog } from "../capability-catalog.js";
import { gateAdmitted } from "../capability-gate.js";
import type { EntraIdentityRef, GatedCapability } from "../capability-authority-contract.js";
import { parseHostConfig, type HostConfig } from "../config.js";
import { parseDelegatedScope } from "../delegated-scope.js";
import { parseDynamicsOrgHost, type DynamicsOrgHost } from "../dynamics-org-host.js";
import { parseEntraClientId, parseEntraObjectId, parseEntraTenantId } from "../entra-guid.js";
import { parseRealmSubject } from "../jwt-validation.js";
import type { Unbranded } from "../primitives.js";
import { cacheKeyOf, type EncodedCacheKey } from "../token-cache.js";
import type {
  AuthorityMode,
  CapabilityCatalog,
  CapabilityResource,
  CapabilityScope,
  DelegatedTokenExpectation,
  EntraClientId,
  EntraObjectId,
  EntraTenantId,
  RealmSubject,
} from "../run-authority-contract.js";
import type { NonEmptyArray, NonEmptyReadonlySet } from "../primitives.js";

/** The Ok value, or a thrown test failure naming the error. */
export const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

// ── The host config ──────────────────────────────────────────────────────────

/**
 * The smallest env parseHostConfig accepts: the required keys alone, so no
 * capability-authority leg is configured. The one copy of the config's input
 * contract in the domain suites: a key the config comes to require is added
 * here, once.
 */
export const VALID_HOST_ENV: Readonly<Record<string, string>> = {
  DAGS_REPO_URL: "https://example.com/dags.git",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "0123456789abcdef-admin-token",
  ANTHROPIC_API_KEY: "sk-ant-test",
};

/**
 * VALID_HOST_ENV with `overrides` laid over it (an undefined override unsets
 * the key), parsed by the production parser: the HostConfig loadConfig would
 * hand the host. A refusal is a fixture defect and fails the test naming the
 * parser's issues.
 */
export const hostConfigOf = (overrides: Readonly<Record<string, string | undefined>> = {}): HostConfig =>
  unwrap(parseHostConfig({ ...VALID_HOST_ENV, ...overrides }));

// ── The capability catalog ───────────────────────────────────────────────────

/** A catalog the test states as valid, parsed by the catalog's one parser. */
export const parsedCatalog = (raw: unknown): CapabilityCatalog => unwrap(parseCapabilityCatalog(raw));

/**
 * The scope a one-entry catalog stating `name` under `authority` against
 * `resource` mints, a delegated one with the one permission User.Read
 * (ADR-0106), or a built-in capability's standard permissions (ADR-0109):
 * the parser's refusal, a name outside the catalog grammar included, fails
 * the fixture with the parser's own fault.
 */
export const catalogScope = (name: string, authority: AuthorityMode = "app", resource: CapabilityResource = "graph"): CapabilityScope => {
  const permissions = delegableOf(name)?.standard ?? ["User.Read"];
  const entry = authority === "delegated" ? { authority, resource, permissions } : { authority, resource };
  const scope = parsedCatalog({ [name]: entry }).get(name);
  if (scope === undefined) throw new Error(`fixture: the one-entry catalog of '${name}' has no '${name}'`);
  return scope;
};

/**
 * A gated capability built the way the mint path builds one: a parsed catalog
 * entry stated against `resource`, admitted, then gated against an assignment
 * of just that name and the Dynamics org host.
 */
export const gatedCapability = (name: string, resource: CapabilityResource, dynamicsOrgHost: string): GatedCapability => {
  const decision = gateAdmitted(admittedCapabilityOf(catalogScope(name, "app", resource)), new Set([name]), orgHostOf(dynamicsOrgHost));
  if (decision.kind !== "gated") throw new Error(`fixture: '${name}' did not gate`);
  return decision.gated;
};

/** A Dynamics org host as config parses DYNAMICS_ORG_HOST: the contracts carry the parsed host, never a string (#73). */
export const orgHostOf = (raw: string): DynamicsOrgHost => unwrap(parseDynamicsOrgHost(raw));

// ── Entra ids, minted by entra-guid.ts's parsers ─────────────────────────────

/*
 * No test casts to an Entra brand: each fixture id goes through the brand's
 * one parser, so it holds the GUID grammar and the lowercase spelling every
 * production value holds, and a bad literal fails the fixture. The forged
 * identities below are the one documented exception.
 */

export const entraTenant = (raw: string): EntraTenantId => unwrap(parseEntraTenantId(raw));

export const entraClient = (raw: string): EntraClientId => unwrap(parseEntraClientId(raw));

export const entraObject = (raw: string): EntraObjectId => unwrap(parseEntraObjectId(raw));

// ── Realm-side ids, minted by their one parsers ──────────────────────────────

/** An agent client id through parseAgentClientId: a literal the parser refuses fails the fixture. */
export const agentClientIdOf = (raw: string): AgentClientId => unwrap(parseAgentClientId(raw));

/** A realm subject through parseRealmSubject, the validator's own parser. */
export const realmSubjectOf = (raw: string): RealmSubject => unwrap(parseRealmSubject(raw));

/**
 * A delegated-token expectation over parsed ids and a parsed scope. Production
 * builds one only in run-authority.ts's expectationFor; this is that line's
 * twin, taking Unbranded<DelegatedTokenExpectation>, so a field the contract
 * adds or retypes fails to compile here.
 */
export const delegatedTokenExpectation = (raw: {
  readonly tenant: string;
  readonly audience: string;
  readonly clients: NonEmptyArray<string>;
  readonly scope: string;
}): DelegatedTokenExpectation =>
  brandExpectation({
    tenant: entraTenant(raw.tenant),
    audience: entraClient(raw.audience),
    // The input type proves the list non-empty, as authority-legs.ts's nonEmptySetOf takes it.
    clients: new Set(raw.clients.map(entraClient)) as ReadonlySet<EntraClientId> as NonEmptyReadonlySet<EntraClientId>,
    scope: unwrap(parseDelegatedScope(raw.scope)),
  });

const brandExpectation = (expectation: Unbranded<DelegatedTokenExpectation>): DelegatedTokenExpectation =>
  expectation as DelegatedTokenExpectation;

// ── Entra identities, as the wiring's resolver builds them ───────────────────

/** An agent-id identity over parsed GUIDs: no builder is exported outside the wiring, so the fixture assembles the parsed ids. */
export const agentIdIdentity = (tenant: string, blueprint: string, identity: string): EntraIdentityRef =>
  identityRef({ model: "agent-id", tenant: entraTenant(tenant), blueprint: entraClient(blueprint), identity: entraClient(identity) });

/** An app-registration identity over parsed GUIDs. */
export const appRegistrationIdentity = (tenant: string, identity: string): EntraIdentityRef =>
  identityRef({ model: "app-registration", tenant: entraTenant(tenant), identity: entraClient(identity) });

const identityRef = (ref: Unbranded<EntraIdentityRef>): EntraIdentityRef => ref as EntraIdentityRef;

/*
 * UNSAFE: identities whose components are any string, branded without the
 * parsers. They exist only for the cache-key encoding probes, which must show
 * the key stays injective even over components no parser would produce (the
 * key delimiter, digits, the empty string). Never use them where a value
 * stands for a production identity.
 */

export const forgedAgentIdIdentity = (tenant: string, blueprint: string, identity: string): EntraIdentityRef =>
  identityRef({
    model: "agent-id",
    tenant: tenant as EntraTenantId,
    blueprint: blueprint as EntraClientId,
    identity: identity as EntraClientId,
  });

export const forgedAppRegistrationIdentity = (tenant: string, identity: string): EntraIdentityRef =>
  identityRef({ model: "app-registration", tenant: tenant as EntraTenantId, identity: identity as EntraClientId });

// ── Credential cache keys ────────────────────────────────────────────────────

const FIXTURE_TENANT = "11111111-1111-4111-8111-111111111111";
const FIXTURE_CAPABILITY = gatedCapability("msgraph:mail.send", "graph", "org.crm4.dynamics.com");

/**
 * An app credential cache key, encoded by `cacheKeyOf`, whose agent identity
 * is `label`: distinct labels give distinct keys, equal labels the same key.
 * For tests of the cache and the cell, whose subject is not the key itself, so
 * `label` is any string (a forged identity, never a production one).
 */
export const cacheKeyFor = (label: string): EncodedCacheKey =>
  cacheKeyOf({ mode: "app", identity: forgedAppRegistrationIdentity(FIXTURE_TENANT, label), capability: FIXTURE_CAPABILITY });
