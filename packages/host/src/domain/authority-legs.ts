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
 *     its blueprint rule, one Entra identity per mapped agent client), or the
 *     boot is refused naming every offender (AS-013, AS-033). A partial or
 *     absent leg stays dark and fail-closed, named in one boot warning;
 *   - the delegation leg, inside a wired Entra leg ⟸ DELEGATED_CUSTODY_KEYS,
 *     DELEGATED_CLIENT_APPS and DELEGATED_SCOPE.
 * The removed ENTRA_CLIENT_ID is refused by name in every leg state.
 *
 * This module only DECIDES, over the leg types declared in
 * `run-authority-contract.ts`; the host shell builds adapters from the
 * decision. `brokeringOf` is the one owner of "is this host brokering"
 * (IN-21), `mintLegsOf` of the dark-leg rule, `delegationOf` of "does this
 * host delegate" and `delegatedAudienceFor` of the delegated audience (INV-5).
 *
 * @satisfies FR-011, FR-019, NFR-020
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { agentClientIdForDag, parseAgentClientId, type AgentClientId } from "./auth.js";
import type { HostConfig } from "./config.js";
import type { AgentUnmapped } from "./delegated-custody-contract.js";
import { custodySecondsOf } from "./delegated-custody.js";
import type {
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
  MintLegs,
  NonEmptyArray,
  NonEmptyReadonlySet,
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
  | "ENTRA_BLUEPRINT_CLIENT_ID"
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
  "ENTRA_BLUEPRINT_CLIENT_ID",
  "DELEGATED_CUSTODY_KEYS",
  "DELEGATED_CLIENT_APPS",
  "DELEGATED_SCOPE",
  "DELEGATED_CUSTODY_MAX_SEC",
] as const satisfies readonly (keyof LegConfig)[];

type IdentityKey = (typeof IDENTITY_KEYS)[number];

/** The identity keys set in `config`, by name only. */
const setIdentityKeys = (config: Pick<LegConfig, IdentityKey>): readonly IdentityKey[] =>
  IDENTITY_KEYS.filter((key) => config[key] !== undefined);

const REMOVED_ENTRA_CLIENT_ID: IdentityConfigFault = {
  kind: "removed-key",
  key: "ENTRA_CLIENT_ID",
  replacement:
    "set ENTRA_IDENTITY_MODEL and ENTRA_AGENT_IDENTITIES (each agent client's own Entra identity), " +
    "with ENTRA_BLUEPRINT_CLIENT_ID under agent-id",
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
 * Wired iff credentials are present and a token endpoint resolves. With no
 * explicit KEYCLOAK_TOKEN_URL and no realm issuer (an unbrokered host) there is
 * no endpoint, so the leg stays unwired.
 *
 * KeycloakLeg's unwired variant can name only KEYCLOAK_AGENT_CLIENT_CREDENTIALS
 * (KeycloakLegKey, CT-1), so the unbrokered no-endpoint state names that key
 * even when it is set. That state never reaches an operator: a brokered host
 * always has a realm issuer, so its endpoint resolves and its leg is unwired
 * only for absent credentials; an unbrokered host mints nothing, and host.ts
 * warns it with unbrokeredIdentityWarning, never unwiredLegsWarning.
 */
const planKeycloakLeg = (config: LegConfig, realmIssuer: string | undefined): KeycloakLeg => {
  const tokenUrl =
    config.KEYCLOAK_TOKEN_URL ??
    (realmIssuer === undefined ? undefined : `${realmIssuer.replace(/\/$/, "")}/protocol/openid-connect/token`);
  return Object.keys(config.KEYCLOAK_AGENT_CLIENT_CREDENTIALS).length === 0 || tokenUrl === undefined
    ? { kind: "unwired", missing: "KEYCLOAK_AGENT_CLIENT_CREDENTIALS" }
    : { kind: "wired", tokenUrl, credentials: config.KEYCLOAK_AGENT_CLIENT_CREDENTIALS };
};

// ── The configured Entra leg ─────────────────────────────────────────────────

type DeclaredModel =
  | { readonly model: "agent-id"; readonly blueprint: EntraClientId }
  | { readonly model: "app-registration" };

/** ENTRA_IDENTITY_MODEL with its blueprint rule: there is no default model (AS-033). */
const planModel = (
  raw: string | undefined,
  blueprint: EntraClientId | undefined,
): Planned<DeclaredModel> => {
  if (raw === undefined) return err([{ kind: "identity-model-missing" }]);
  if (raw === "agent-id") return blueprint === undefined ? err([{ kind: "blueprint-missing" }]) : ok({ model: raw, blueprint });
  if (raw === "app-registration") {
    return blueprint === undefined ? ok({ model: raw }) : err([{ kind: "blueprint-forbidden", model: raw }]);
  }
  return err([{ kind: "identity-model-unknown", value: raw }]);
};

/**
 * The directory's agents: exactly one Entra identity per mapped agent client
 * (AS-013), none for an agent client no DAG maps, and no identity shared.
 * Every offender is named, sorted; the map keeps the identities' entry order.
 * Every agent client id, mapped or only declared, is minted by
 * parseAgentClientId (agentClientIdForDag reads through it).
 */
const planAgents = (
  agentClientMap: Readonly<Record<string, string>>,
  identities: Readonly<Record<string, EntraClientId>>,
): Planned<ReadonlyMap<AgentClientId, EntraClientId>> => {
  // Every mapped agent client, once, keyed by its name (two DAGs may share one).
  const mapped = new Map<string, AgentClientId>(
    Object.keys(agentClientMap).flatMap((dagId) => {
      const agent = agentClientIdForDag(agentClientMap, dagId);
      return agent === undefined ? [] : [[agent, agent] as const];
    }),
  );
  const entries = Object.entries(identities);
  const missing = [...mapped.values()].filter((agent) => !Object.hasOwn(identities, agent)).sort();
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
    ...(missing.length > 0 ? [{ kind: "agent-identity-missing" as const, agentClientIds: missing }] : []),
    ...(orphans.length > 0 ? [{ kind: "agent-identity-orphan" as const, agentClientIds: orphans }] : []),
    ...shared.map(([entraClientId, agents]) => ({
      kind: "agent-identity-shared" as const,
      entraClientId,
      agentClientIds: [...agents].sort(),
    })),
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

/** A configured Entra leg (tenant and identities both set): wired, or every fault it has. */
const planConfiguredEntraLeg = (
  config: LegConfig,
  tenant: EntraTenantId,
  identities: Readonly<Record<string, EntraClientId>>,
): Planned<EntraLeg> => {
  const parts = both(
    both(planModel(config.ENTRA_IDENTITY_MODEL, config.ENTRA_BLUEPRINT_CLIENT_ID), planAgents(config.AGENT_CLIENT_MAP, identities)),
    planDelegationLeg(config),
  );
  if (!parts.ok) return parts;
  const [[model, agents], delegation] = parts.value;
  const directory: EntraDirectory =
    model.model === "agent-id"
      ? { model: "agent-id", tenant, blueprint: model.blueprint, agents }
      : { model: "app-registration", tenant, agents };
  return ok({ kind: "wired", directory, delegation });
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
 * carry. Under agent-id every mapped agent shares the blueprint; under
 * app-registration it is the agent's own app id. An agent absent from the
 * directory (a parked run can outlive a configuration change) is
 * Err(agent-unmapped) under either model, never a default.
 */
export const delegatedAudienceFor = (directory: EntraDirectory, agent: AgentClientId): Result<EntraClientId, AgentUnmapped> => {
  const own = directory.agents.get(agent);
  if (own === undefined) return err({ kind: "agent-unmapped", agentClientId: agent });
  return ok(directory.model === "agent-id" ? directory.blueprint : own);
};

/** THE dark-leg rule: minting is wired iff both legs are; dark names every missing key of both, Keycloak's first. */
export const mintLegsOf = (legs: AuthorityLegs): MintLegs => {
  const { keycloak, entra } = legs;
  if (keycloak.kind === "unwired") {
    return { kind: "dark", missing: [keycloak.missing, ...(entra.kind === "dark" ? entra.missing : [])] };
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
 * every set ENTRA_* and DELEGATED_* key it ignores, or `undefined` when none
 * is set (NFR-020). Keys only, never a value (NFR-014).
 */
export const unbrokeredIdentityWarning = (config: Pick<LegConfig, IdentityKey>): string | undefined => {
  const ignored = setIdentityKeys(config);
  return ignored.length === 0
    ? undefined
    : "REALM_JWT_ISSUER is unset, so this host brokers no capability authority: " +
        `ignoring ${ignored.join(", ")} (set REALM_JWT_ISSUER to use ${ignored.length === 1 ? "it" : "them"})`;
};

/**
 * The ONE boot warning naming every dark leg by the keys that would wire it
 * (and a dark Entra leg's ignored keys), or `undefined` when every leg,
 * delegation included, is wired (NFR-020). Keys only, never a value (NFR-014).
 * A brokered host's only: there an unwired Keycloak leg means absent
 * credentials (planKeycloakLeg), so the key it names is the one to set.
 */
export const unwiredLegsWarning = (legs: AuthorityLegs): string | undefined => {
  const { keycloak, entra } = legs;
  const dark = [
    ...(keycloak.kind === "unwired" ? [`Keycloak token endpoint (set ${keycloak.missing})`] : []),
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
