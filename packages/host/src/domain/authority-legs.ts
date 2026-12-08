/**
 * Authority Legs — the identity topology: the pure config → decision core of
 * AD-3 config-presence gating (FR-011, FR-019, NFR-020), and the INV-5 owner of
 * the delegated audience.
 *
 * Each leg is wired only when ITS OWN keys are present; there is no global
 * enable flag and no default for any identity key (D4):
 *   - the Keycloak SA-mint leg ⟸ KEYCLOAK_AGENT_CLIENT_CREDENTIALS non-empty
 *     and a token endpoint (KEYCLOAK_TOKEN_URL, else derived from the realm
 *     issuer);
 *   - the Entra leg ⟸ ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES. A configured
 *     leg must then be complete and consistent (the declared identity model,
 *     one Entra identity per mapped agent client and, under agent-id, one
 *     blueprint of its own per mapped agent client), or the boot is refused
 *     naming every offender (AS-013, AS-033). A partial or absent leg stays
 *     dark and fail-closed, named in one boot warning;
 *   - the delegation leg, inside a wired Entra leg ⟸ DELEGATED_CUSTODY_KEYS,
 *     DELEGATED_CLIENT_APPS and DELEGATED_SCOPE.
 * The removed ENTRA_CLIENT_ID is refused by name in every leg state.
 *
 * This module only DECIDES, over the leg types declared in
 * `run-authority-contract.ts`; the host shell builds adapters from the
 * decision. `brokeringOf` is the one owner of "is this host brokering"
 * (IN-21), `mintLegsOf` of the dark-leg rule, `delegationOf` of "does this
 * host delegate" and `delegatedAudienceFor` of the delegated audience (INV-5).
 * `delegatedOverridesFault` refuses CAPABILITY_AUTHORITY marking a capability
 * delegated on a brokered host that does not delegate (ADR-0108).
 *
 * @satisfies FR-011, FR-019, NFR-020
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { agentClientIdForDag, parseAgentClientId, type AgentClientId } from "./auth.js";
import type { HostConfig } from "./config.js";
import type { CapabilityName } from "./capability-catalog.js";
import type { AgentUnmapped } from "./delegated-custody-contract.js";
import { custodySecondsOf } from "./delegated-custody.js";
import type {
  AgentIdIdentity,
  AuthorityLegs,
  BrokeringNow,
  CapabilityCatalog,
  DelegatingEntraLeg,
  DelegationLeg,
  DelegationLegKey,
  DelegationUnavailableKey,
  EntraClientId,
  EntraDirectory,
  EntraLeg,
  EntraLegKey,
  EntraTenantId,
  IdentityConfigFault,
  KeycloakLeg,
  KeycloakLegKey,
  MintLegs,
  NonEmptyArray,
  NonEmptyReadonlySet,
  UnwiredKeycloakLeg,
} from "./run-authority-contract.js";

/** The parsed configuration the legs are planned from. */
type LegConfig = Pick<
  HostConfig,
  | "KEYCLOAK_AGENT_CLIENT_CREDENTIALS"
  | "KEYCLOAK_TOKEN_URL"
  | "AGENT_CLIENT_MAP"
  | "HITL_RUN_TTL_SEC"
  | "ENTRA_TENANT_ID"
  | "ENTRA_AGENT_IDENTITIES"
  | "ENTRA_IDENTITY_MODEL"
  | "ENTRA_AGENT_BLUEPRINTS"
  | "ENTRA_CLIENT_ID"
  | "DELEGATED_CUSTODY_KEYS"
  | "DELEGATED_CLIENT_APPS"
  | "DELEGATED_SCOPE"
  | "DELEGATED_CUSTODY_MAX_SEC"
>;

/** Every ENTRA_* and DELEGATED_* identity key a warning names as ignored when set, in this order. */
const IDENTITY_KEYS = [
  "ENTRA_TENANT_ID",
  "ENTRA_AGENT_IDENTITIES",
  "ENTRA_IDENTITY_MODEL",
  "ENTRA_AGENT_BLUEPRINTS",
  "DELEGATED_CUSTODY_KEYS",
  "DELEGATED_CLIENT_APPS",
  "DELEGATED_SCOPE",
  "DELEGATED_CUSTODY_MAX_SEC",
] as const satisfies readonly (keyof LegConfig)[];

type IdentityKey = (typeof IDENTITY_KEYS)[number];

/** The identity keys set in `config`, by name only. */
const setIdentityKeys = (config: Pick<LegConfig, IdentityKey>): readonly IdentityKey[] =>
  IDENTITY_KEYS.filter((key) => config[key] !== undefined);

/** The keys an unbrokered host ignores: every identity key, and CAPABILITY_AUTHORITY, which only a brokered host applies. */
type UnbrokeredIgnoredKey = IdentityKey | "CAPABILITY_AUTHORITY";

const REMOVED_ENTRA_CLIENT_ID: IdentityConfigFault = {
  kind: "removed-key",
  key: "ENTRA_CLIENT_ID",
  replacement:
    "set ENTRA_IDENTITY_MODEL and ENTRA_AGENT_IDENTITIES (each agent client's own Entra identity), " +
    "with ENTRA_AGENT_BLUEPRINTS (each agent client's own blueprint) under agent-id",
};

/**
 * Two parts, or every fault of both in order. The faults fold head and tail,
 * so the NonEmptyArray is non-empty by construction: no "proved non-empty"
 * check, no throw.
 */
const both = <A, B, E1, E2>(
  a: Result<A, NonEmptyArray<E1>>,
  b: Result<B, NonEmptyArray<E2>>,
): Result<readonly [A, B], NonEmptyArray<E1 | E2>> => {
  if (!a.ok) {
    const [first, ...rest] = a.error;
    const faults: NonEmptyArray<E1 | E2> = [first, ...rest, ...(b.ok ? [] : b.error)];
    return err(faults);
  }
  return b.ok ? ok([a.value, b.value] as const) : b;
};

/** A presence key's value when set, else the key as the one missing. */
const present = <K extends string, V>(key: K, value: V | undefined): Result<V, NonEmptyArray<K>> =>
  value === undefined ? err([key] as const) : ok(value);

/** The NonEmptyReadonlySet a leg holds, built from a NonEmptyArray: the argument's type is the brand's proof. */
const nonEmptySetOf = <T>(xs: NonEmptyArray<T>): NonEmptyReadonlySet<T> => new Set(xs) as ReadonlySet<T> as NonEmptyReadonlySet<T>;

/** A planned part of the topology, or every fault it has. */
type Planned<T> = Result<T, NonEmptyArray<IdentityConfigFault>>;

// ── The Keycloak leg ─────────────────────────────────────────────────────────

/**
 * Wired iff credentials are present and a token endpoint resolves; unwired
 * stating which of the two is absent (#73), at least one by type. With no
 * explicit KEYCLOAK_TOKEN_URL and no realm issuer (an unbrokered host) there
 * is no endpoint.
 */
const planKeycloakLeg = (config: LegConfig, realmIssuer: string | undefined): KeycloakLeg => {
  const credentials = config.KEYCLOAK_AGENT_CLIENT_CREDENTIALS;
  const tokenUrl =
    config.KEYCLOAK_TOKEN_URL ??
    (realmIssuer === undefined ? undefined : `${realmIssuer.replace(/\/$/, "")}/protocol/openid-connect/token`);
  if (Object.keys(credentials).length === 0) return { kind: "unwired", credentials: "absent", endpoint: tokenUrl === undefined ? "absent" : "set" };
  if (tokenUrl === undefined) return { kind: "unwired", credentials: "set", endpoint: "absent" };
  return { kind: "wired", tokenUrl, credentials };
};

/**
 * The one derivation of the keys that would wire an unwired Keycloak leg: each
 * absent key, the credentials first, so every key named is one to set and none
 * is named twice. mintLegsOf and the boot warning both list these.
 */
export const keycloakMissingOf = (leg: UnwiredKeycloakLeg): NonEmptyArray<KeycloakLegKey> =>
  match(leg)
    .returnType<NonEmptyArray<KeycloakLegKey>>()
    .with({ credentials: "absent", endpoint: "absent" }, () => ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "KEYCLOAK_TOKEN_URL"])
    .with({ credentials: "absent", endpoint: "set" }, () => ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"])
    .with({ credentials: "set", endpoint: "absent" }, () => ["KEYCLOAK_TOKEN_URL"])
    .exhaustive();

// ── The configured Entra leg ─────────────────────────────────────────────────

type DeclaredModel =
  | { readonly model: "agent-id"; readonly blueprints: Readonly<Record<string, EntraClientId>> }
  | { readonly model: "app-registration" };

/**
 * ENTRA_IDENTITY_MODEL with its blueprint rule: there is no default model
 * (AS-033). ENTRA_AGENT_BLUEPRINTS is forbidden under app-registration; under
 * agent-id an unset map is an empty one, so planAgentMap names every mapped
 * agent client as missing its blueprint.
 */
const planModel = (
  raw: string | undefined,
  blueprints: Readonly<Record<string, EntraClientId>> | undefined,
): Planned<DeclaredModel> => {
  if (raw === undefined) return err([{ kind: "identity-model-missing" }]);
  if (raw === "agent-id") return ok({ model: raw, blueprints: blueprints ?? {} });
  if (raw === "app-registration") {
    return blueprints === undefined ? ok({ model: raw }) : err([{ kind: "blueprint-forbidden", model: raw }]);
  }
  return err([{ kind: "identity-model-unknown", value: raw }]);
};

/** Every agent client a DAG maps, once, keyed by its name (two DAGs may share one), each minted by parseAgentClientId. */
const mappedAgentsOf = (agentClientMap: Readonly<Record<string, string>>): ReadonlyMap<string, AgentClientId> =>
  new Map(
    Object.keys(agentClientMap).flatMap((dagId) => {
      const agent = agentClientIdForDag(agentClientMap, dagId);
      return agent === undefined ? [] : [[agent, agent] as const];
    }),
  );

/** How one agent-keyed Entra map names its three offences. */
type AgentMapFaults = {
  readonly missing: (agentClientIds: readonly AgentClientId[]) => IdentityConfigFault;
  readonly orphan: (agentClientIds: readonly string[]) => IdentityConfigFault;
  readonly shared: (entraClientId: EntraClientId, agentClientIds: readonly AgentClientId[]) => IdentityConfigFault;
};

const IDENTITY_FAULTS: AgentMapFaults = {
  missing: (agentClientIds) => ({ kind: "agent-identity-missing", agentClientIds }),
  orphan: (agentClientIds) => ({ kind: "agent-identity-orphan", agentClientIds }),
  shared: (entraClientId, agentClientIds) => ({ kind: "agent-identity-shared", entraClientId, agentClientIds }),
};

/**
 * A shared blueprint is the cross-agent hole this check closes: Entra issues
 * a blueprint's T1 for any agent identity under it to any assertion that
 * matches any of its federated credentials (NFR-011).
 */
const BLUEPRINT_FAULTS: AgentMapFaults = {
  missing: (agentClientIds) => ({ kind: "blueprint-missing", agentClientIds }),
  orphan: (agentClientIds) => ({ kind: "blueprint-orphan", agentClientIds }),
  shared: (entraClientId, agentClientIds) => ({ kind: "blueprint-shared", entraClientId, agentClientIds }),
};

/**
 * One agent-keyed Entra map (ENTRA_AGENT_IDENTITIES, or ENTRA_AGENT_BLUEPRINTS
 * under agent-id): exactly one entry per mapped agent client (AS-013), none
 * for an agent client no DAG maps, and no id held by two agent clients. Every
 * offender is named, sorted; the map keeps the record's entry order and holds
 * exactly the mapped agent clients.
 */
const planAgentMap = (
  mapped: ReadonlyMap<string, AgentClientId>,
  ids: Readonly<Record<string, EntraClientId>>,
  faults: AgentMapFaults,
): Planned<ReadonlyMap<AgentClientId, EntraClientId>> => {
  const entries = Object.entries(ids);
  const missing = [...mapped.values()].filter((agent) => !Object.hasOwn(ids, agent)).sort();
  const orphans = entries.map(([agent]) => agent).filter((agent) => !mapped.has(agent)).sort();
  // Every declared holder through the brand's parser. A key it refuses is no
  // mapped agent (each mapped id parsed), so it is already named an orphan.
  const declared = entries.flatMap(([key, id]) => {
    const agent = parseAgentClientId(key);
    return agent.ok ? [[agent.value, id] as const] : [];
  });
  const holders = new Map<EntraClientId, readonly AgentClientId[]>();
  for (const [agent, id] of declared) holders.set(id, [...(holders.get(id) ?? []), agent]);
  // Holder keys are distinct, so the comparator never meets an equal pair.
  const shared = [...holders].filter(([, agents]) => agents.length > 1).sort(([a], [b]) => (a < b ? -1 : 1));
  const [first, ...rest]: readonly IdentityConfigFault[] = [
    ...(missing.length > 0 ? [faults.missing(missing)] : []),
    ...(orphans.length > 0 ? [faults.orphan(orphans)] : []),
    ...shared.map(([entraClientId, agents]) => faults.shared(entraClientId, [...agents].sort())),
  ];
  if (first !== undefined) return err([first, ...rest]);
  return ok(
    new Map(entries.flatMap(([name, id]) => {
      const agent = mapped.get(name);
      return agent === undefined ? [] : [[agent, id] as const];
    })),
  );
};

/**
 * The agent-id directory's agents: each mapped agent client's own blueprint
 * and its agent identity. Both maps hold exactly the mapped agent clients
 * (planAgentMap refused any missing or orphan entry), so every identity has
 * its blueprint.
 */
const agentIdAgentsOf = (
  identities: ReadonlyMap<AgentClientId, EntraClientId>,
  blueprints: ReadonlyMap<AgentClientId, EntraClientId>,
): ReadonlyMap<AgentClientId, AgentIdIdentity> =>
  new Map(
    [...identities].flatMap(([agent, identity]) => {
      const blueprint = blueprints.get(agent);
      return blueprint === undefined ? [] : [[agent, { blueprint, identity }] as const];
    }),
  );

/**
 * The delegation leg: wired iff its three presence keys are set; any unset key
 * makes it dark. With all three set, a custody max above the run TTL is a
 * refusal (custody-max-exceeds-run-ttl), never dark (FR-017). Total: the
 * custody max and the run TTL arrive parsed (CustodyMaxSeconds,
 * RecordTtlSeconds), so nothing here re-parses them or can find them invalid.
 */
const planDelegationLeg = (config: LegConfig): Planned<DelegationLeg> => {
  const presence = both(
    both(present("DELEGATED_CUSTODY_KEYS", config.DELEGATED_CUSTODY_KEYS), present("DELEGATED_CLIENT_APPS", config.DELEGATED_CLIENT_APPS)),
    present("DELEGATED_SCOPE", config.DELEGATED_SCOPE),
  );
  if (!presence.ok) {
    const missing: NonEmptyArray<DelegationLegKey> = presence.error;
    return ok({ kind: "dark", missing });
  }
  const [[keys, apps], scope] = presence.value;
  // Config parsed both into their brands, so the only custody fault left is a max above the run TTL.
  const maxSec = custodySecondsOf(config.DELEGATED_CUSTODY_MAX_SEC, config.HITL_RUN_TTL_SEC);
  if (!maxSec.ok) return err([maxSec.error]);
  return ok({ kind: "wired", keys, maxSec: maxSec.value, clients: nonEmptySetOf(apps), scope });
};

/**
 * The directory under the declared model. Under agent-id the blueprints are a
 * second agent-keyed map, checked like the identities and in the same pass,
 * so identity and blueprint faults are reported together.
 */
const planDirectory = (
  tenant: EntraTenantId,
  mapped: ReadonlyMap<string, AgentClientId>,
  model: Planned<DeclaredModel>,
  identities: Planned<ReadonlyMap<AgentClientId, EntraClientId>>,
): Planned<EntraDirectory> => {
  if (model.ok && model.value.model === "agent-id") {
    const parts = both(identities, planAgentMap(mapped, model.value.blueprints, BLUEPRINT_FAULTS));
    return parts.ok ? ok({ model: "agent-id", tenant, agents: agentIdAgentsOf(...parts.value) }) : parts;
  }
  // Here the model is app-registration, or refused (both then reports its faults first).
  const parts = both(model, identities);
  return parts.ok ? ok({ model: "app-registration", tenant, agents: parts.value[1] }) : parts;
};

/** The keys the directory is planned from, beside the tenant and the identities. */
export type DirectoryConfig = Pick<LegConfig, "AGENT_CLIENT_MAP" | "ENTRA_IDENTITY_MODEL" | "ENTRA_AGENT_BLUEPRINTS">;

/**
 * The Entra directory a configured Entra leg holds: every agent client a DAG
 * maps, with its own identity, and its own blueprint under agent-id; or every
 * identity fault (AS-013, AS-033). The one planner of the directory: the
 * boot's Entra leg and agent onboarding (ADR-0109) both read it here. Pure.
 */
export const planEntraDirectory = (
  config: DirectoryConfig,
  tenant: EntraTenantId,
  identities: Readonly<Record<string, EntraClientId>>,
): Planned<EntraDirectory> => {
  const mapped = mappedAgentsOf(config.AGENT_CLIENT_MAP);
  return planDirectory(
    tenant,
    mapped,
    planModel(config.ENTRA_IDENTITY_MODEL, config.ENTRA_AGENT_BLUEPRINTS),
    planAgentMap(mapped, identities, IDENTITY_FAULTS),
  );
};

/** A configured Entra leg (tenant and identities both set): wired, or every fault it has. */
const planConfiguredEntraLeg = (
  config: LegConfig,
  tenant: EntraTenantId,
  identities: Readonly<Record<string, EntraClientId>>,
): Planned<EntraLeg> => {
  const directory = planEntraDirectory(config, tenant, identities);
  const parts = both(directory, planDelegationLeg(config));
  if (!parts.ok) return parts;
  const [wired, delegation] = parts.value;
  return ok({ kind: "wired", directory: wired, delegation });
};

/** The Entra leg: configured iff ENTRA_TENANT_ID and ENTRA_AGENT_IDENTITIES are both set (NFR-020). */
const planEntraLeg = (config: LegConfig): Planned<EntraLeg> => {
  const presence = both(present("ENTRA_TENANT_ID", config.ENTRA_TENANT_ID), present("ENTRA_AGENT_IDENTITIES", config.ENTRA_AGENT_IDENTITIES));
  if (presence.ok) {
    const [tenant, identities] = presence.value;
    return planConfiguredEntraLeg(config, tenant, identities);
  }
  const missing: NonEmptyArray<EntraLegKey> = presence.error;
  return ok({ kind: "dark", missing, ignored: setIdentityKeys(config) });
};

/**
 * Plan every authority leg from the parsed configuration, or refuse it with
 * every identity fault (AS-013, AS-033, FR-019): a configured Entra leg that is
 * incomplete or inconsistent, and the removed ENTRA_CLIENT_ID in any leg state.
 * A partial or absent leg is not a fault: it is dark. Pure.
 */
export const planAuthorityLegs = (
  config: LegConfig,
  realmIssuer: string | undefined,
): Planned<AuthorityLegs> => {
  const entra = planEntraLeg(config);
  const removed = config.ENTRA_CLIENT_ID === undefined ? undefined : REMOVED_ENTRA_CLIENT_ID;
  if (!entra.ok) return err(removed === undefined ? entra.error : [removed, ...entra.error]);
  if (removed !== undefined) return err([removed]);
  return ok({ keycloak: planKeycloakLeg(config, realmIssuer), entra: entra.value });
};

// ── Readers of the planned legs ──────────────────────────────────────────────

/** Whether a host can take user-delegated runs, and if not, the keys that would let it (D4: never a default). */
export type DelegationAnswer =
  | { readonly kind: "delegating"; readonly leg: DelegatingEntraLeg }
  | { readonly kind: "unavailable"; readonly missing: NonEmptyArray<DelegationUnavailableKey> };

/** The one parse of "does this host delegate": the dark Entra leg's keys, else the dark delegation leg's. */
export const delegationOf = (entra: EntraLeg): DelegationAnswer => {
  if (entra.kind === "dark") return { kind: "unavailable", missing: entra.missing };
  const { delegation } = entra;
  if (delegation.kind === "dark") return { kind: "unavailable", missing: delegation.missing };
  return { kind: "delegating", leg: { ...entra, delegation } };
};

/**
 * INV-5: the ONE source of the audience a delegated Entra user token must
 * carry: the agent's own blueprint under agent-id, the agent's own app id
 * under app-registration. Either way the audience is the agent's alone, so a
 * user token presented for one agent is never one another agent can spend.
 * An agent absent from the directory (a parked run can outlive a
 * configuration change) is Err(agent-unmapped) under either model, never a
 * default.
 */
export const delegatedAudienceFor = (directory: EntraDirectory, agent: AgentClientId): Result<EntraClientId, AgentUnmapped> => {
  const audience = directory.model === "agent-id" ? directory.agents.get(agent)?.blueprint : directory.agents.get(agent);
  return audience === undefined ? err({ kind: "agent-unmapped", agentClientId: agent }) : ok(audience);
};

/**
 * The boot refusal for CAPABILITY_AUTHORITY marking capabilities delegated
 * (`delegated`, in the order it names them) on a brokered host that cannot
 * delegate (ADR-0108). The operator set two things that contradict each
 * other, so the boot names both the capabilities and the keys that would wire
 * delegation, rather than every run needing one being refused
 * delegation-unconfigured. `undefined` when none is marked delegated, when the
 * host delegates, or when it brokers nothing (its boot warning names the key
 * as ignored). The code catalog marks none delegated, and an embedder's
 * catalog is the product's own: neither is checked here.
 */
export const delegatedOverridesFault = (
  realmIssuer: string | undefined,
  entra: EntraLeg,
  delegated: readonly CapabilityName[],
): IdentityConfigFault | undefined => {
  const [first, ...rest] = delegated;
  if (realmIssuer === undefined || first === undefined) return undefined;
  const delegation = delegationOf(entra);
  return delegation.kind === "delegating"
    ? undefined
    : { kind: "delegation-required-by-override", capabilities: [first, ...rest], missing: delegation.missing };
};

/** THE dark-leg rule: minting is wired iff both legs are; dark names every missing key of both, Keycloak's first. */
export const mintLegsOf = (legs: AuthorityLegs): MintLegs => {
  const { keycloak, entra } = legs;
  if (keycloak.kind === "unwired") {
    const [first, ...rest] = keycloakMissingOf(keycloak);
    return { kind: "dark", missing: [first, ...rest, ...(entra.kind === "dark" ? entra.missing : [])] };
  }
  if (entra.kind === "dark") return { kind: "dark", missing: entra.missing };
  return { kind: "wired", keycloak, entra };
};

/**
 * IN-21: the one owner of "is this host brokering". Brokered iff the realm
 * issuer is set, carrying the boot catalog and the planned Entra leg itself;
 * nothing else re-derives brokering from REALM_JWT_ISSUER or the leg keys.
 */
export const brokeringOf = (realmIssuer: string | undefined, legs: AuthorityLegs, catalog: CapabilityCatalog): BrokeringNow =>
  realmIssuer === undefined ? { kind: "unbrokered" } : { kind: "brokered", catalog, entra: legs.entra };

/**
 * The ONE boot warning of an unbrokered host (no REALM_JWT_ISSUER) naming
 * every set ENTRA_* and DELEGATED_* key, and CAPABILITY_AUTHORITY, it
 * ignores, or `undefined` when none is set (NFR-020). Keys only, never a value
 * (NFR-014).
 */
export const unbrokeredIdentityWarning = (config: Pick<HostConfig, UnbrokeredIgnoredKey>): string | undefined => {
  const ignored: readonly UnbrokeredIgnoredKey[] = [
    ...setIdentityKeys(config),
    ...(config.CAPABILITY_AUTHORITY === undefined ? [] : ["CAPABILITY_AUTHORITY" as const]),
  ];
  return ignored.length === 0
    ? undefined
    : "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: " +
        `ignoring ${ignored.join(", ")} (set REALM_JWT_ISSUER to use ${ignored.length === 1 ? "it" : "them"})`;
};

/**
 * The ONE boot warning naming every dark leg by the keys that would wire it
 * (and a dark Entra leg's ignored keys), or `undefined` when every leg,
 * delegation included, is wired (NFR-020). Keys only, never a value (NFR-014).
 * Each leg names exactly its absent keys (keycloakMissingOf, #73), so every
 * key it names is one to set.
 */
export const unwiredLegsWarning = (legs: AuthorityLegs): string | undefined => {
  const { keycloak, entra } = legs;
  const dark = [
    ...(keycloak.kind === "unwired" ? [`Keycloak agent mint (set ${keycloakMissingOf(keycloak).join(", ")})`] : []),
    ...(entra.kind === "dark"
      ? [
          `Entra agent identity (set ${entra.missing.join(", ")}` +
            (entra.ignored.length > 0 ? `; ignoring ${entra.ignored.join(", ")})` : ")"),
        ]
      : []),
    ...(entra.kind === "wired" && entra.delegation.kind === "dark"
      ? [`delegated user authority (set ${entra.delegation.missing.join(", ")})`]
      : []),
  ];
  return dark.length === 0
    ? undefined
    : "capability authority leg(s) not wired — remain fail-closed (assigned scopes surface " +
        `authority-unavailable{authority-unconfigured}): ${dark.join("; ")}`;
};
