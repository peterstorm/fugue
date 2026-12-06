/**
 * Agent onboarding (ADR-0109): the one admin step that makes Entra hold
 * exactly what the host's configuration delegates for an agent client. Pure.
 *
 * `onboardingTargetsOf` reads each selected agent's target from the host's
 * own configuration (the directory through planEntraDirectory, the audience
 * through delegatedAudienceFor, INV-5, the modes through the loaded catalog,
 * INV-2), so onboarding and the host it onboards for never disagree about an
 * audience, a scope or a permission. `planOnboarding` compares one target with
 * what Entra holds (`ObservedDirectory`, parsed by the adapter) and answers the
 * changes that make them agree, in the order they apply, or every fault that
 * stops it. A directory that already agrees plans nothing, so planning after
 * applying a plan plans nothing: onboarding is repeatable.
 *
 * A delegating target names, on the agent's delegated audience application
 * (its own app under app-registration, its own blueprint under agent-id):
 *
 *   - the identifier URI `api://<audience>`, v2 tokens, and DELEGATED_SCOPE
 *     exposed, admin consent only, enabled;
 *   - exactly DELEGATED_CLIENT_APPS pre-authorized for that scope (D4);
 *   - tenant-wide (AllPrincipals) consent, granted to the audience's service
 *     principal, of exactly the permissions its delegated capabilities name,
 *     per resource (ADR-0106), plus Graph offline_access, which on-behalf-of
 *     needs to keep a refresh credential (D8 a);
 *   - the same permissions as the application's required access (its Scope
 *     entries; its app roles are app mode's and stay as they are);
 *   - under agent-id, the same permissions declared inheritable on the
 *     blueprint, so its agent identity does on-behalf-of with no consent of
 *     its own (it cannot take one: AADSTS82014).
 *
 * An offboarding target (an agent the configuration no longer delegates for)
 * names none of these: no client pre-authorized, the scope disabled, no
 * consent, no required delegated access and nothing inheritable. Selecting
 * every agent (`all`) plans each one by what the configuration says of it, so
 * a delegation left behind on an agent that no longer delegates is found too.
 *
 * The managed resources are Graph and Dataverse, the two the host brokers.
 * On those, consent and inheritance are made exact: a permission the
 * configuration does not name is removed, because the audience's principal
 * could otherwise be issued it, and a consent for one user (which the
 * configuration never names) is revoked. Every other resource is left as it is.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { parseAgentClientId, type AgentClientId } from "./auth.js";
import { delegatedAudienceFor, planEntraDirectory } from "./authority-legs.js";
import { delegableOf, grantOf, resourceOf, type CapabilityName } from "./capability-catalog.js";
import type { OnboardingConfig } from "./config.js";
import type {
  Brand,
  CapabilityCatalog,
  CapabilityResource,
  DelegatedPermissions,
  DelegatedScope,
  EntraApplicationObjectId,
  EntraClientId,
  EntraDirectory,
  EntraPermissionId,
  EntraServicePrincipalId,
  EntraTenantId,
  IdentityConfigFault,
  NonEmptyArray,
} from "./run-authority-contract.js";

// ── The resources ────────────────────────────────────────────────────────────

/** The Entra application publishing each brokered resource's delegated permissions: Microsoft Graph, and Dataverse. */
export const ENTRA_RESOURCE_APPS: { readonly [R in CapabilityResource]: EntraClientId } = Object.freeze({
  graph: "00000003-0000-0000-c000-000000000000" as EntraClientId,
  dynamics: "00000007-0000-0000-c000-000000000000" as EntraClientId,
});

// Object.keys widens to string; the keys of this frozen literal are exactly CapabilityResource.
const resourcesOf = (apps: typeof ENTRA_RESOURCE_APPS): readonly CapabilityResource[] => Object.keys(apps) as CapabilityResource[];

/** The resources onboarding manages, in the order it plans them: every CapabilityResource, as ENTRA_RESOURCE_APPS names one per resource. */
export const MANAGED_RESOURCES: readonly CapabilityResource[] = resourcesOf(ENTRA_RESOURCE_APPS);

/** On-behalf-of asks for a refresh credential (D8 a); Graph publishes the permission that allows it. */
const OFFLINE_ACCESS = "offline_access";

const isManagedResourceApp = (app: EntraClientId): boolean => MANAGED_RESOURCES.some((resource) => ENTRA_RESOURCE_APPS[resource] === app);

// ── The target ───────────────────────────────────────────────────────────────

/** A capability the configuration delegates: its catalog name, its resource and its exact permissions. */
export type DelegatedCapability = {
  readonly capability: CapabilityName;
  readonly resource: CapabilityResource;
  readonly permissions: DelegatedPermissions;
};

/** What the operator asked for: make Entra delegate for the agent, or withdraw a delegation the configuration no longer names. */
export type OnboardingIntent = "delegate" | "offboard";

/** What Entra must hold for one agent client, read from the host's configuration. */
export type OnboardingTarget = {
  readonly agent: AgentClientId;
  /** The tenant the directory is in: an admin token from any other is refused. */
  readonly tenant: EntraTenantId;
  readonly model: EntraDirectory["model"];
  /** The agent's delegated audience application (delegatedAudienceFor, INV-5); its service principal holds the consent. */
  readonly audience: EntraClientId;
  readonly scope: DelegatedScope;
  readonly delegation:
    | {
        readonly kind: "delegate";
        readonly clients: NonEmptyArray<EntraClientId>;
        readonly capabilities: NonEmptyArray<DelegatedCapability>;
      }
    | { readonly kind: "offboard" };
};

/** Which agents to onboard: the ones named, or every agent of the directory. */
export type OnboardingSelection =
  | { readonly kind: "agents"; readonly agents: NonEmptyArray<string> }
  | { readonly kind: "all" };

/** A capability an agent is assigned, with the standard permissions it would be delegated with (ADR-0109). */
export type DelegationSuggestion = { readonly capability: CapabilityName; readonly permissions: NonEmptyArray<string> };

/** Why no target could be read for the selection. Names keys and agents, never a value. */
export type OnboardingRefusal =
  | { readonly kind: "entra-unconfigured"; readonly missing: NonEmptyArray<"ENTRA_TENANT_ID" | "ENTRA_AGENT_IDENTITIES"> }
  | { readonly kind: "identity-config-invalid"; readonly faults: NonEmptyArray<IdentityConfigFault> }
  | { readonly kind: "delegation-keys-missing"; readonly missing: NonEmptyArray<"DELEGATED_SCOPE" | "DELEGATED_CLIENT_APPS"> }
  | { readonly kind: "agent-unmapped"; readonly agent: string }
  /** The agent is assigned capabilities the loaded catalog lacks: onboarding for another catalog than the host boots with would strip them. */
  | { readonly kind: "assignment-uncatalogued"; readonly agent: AgentClientId; readonly capabilities: NonEmptyArray<CapabilityName> }
  | { readonly kind: "delegates-nothing"; readonly agent: AgentClientId; readonly suggestions: readonly DelegationSuggestion[] }
  | { readonly kind: "still-delegates"; readonly agent: AgentClientId; readonly capabilities: NonEmptyArray<CapabilityName> }
  | { readonly kind: "no-agent-selected" }
  /** `--all --offboard` against a configuration delegating nothing for any agent: most likely CAPABILITY_AUTHORITY is missing, not a decision to offboard everyone. */
  | { readonly kind: "nothing-delegated" };

const nonEmpty = <T>(xs: readonly T[]): NonEmptyArray<T> | undefined => {
  const [first, ...rest] = xs;
  return first === undefined ? undefined : [first, ...rest];
};

/** `f` over every element: every value, or every error. */
const traverse = <A, B, E>([first, ...rest]: NonEmptyArray<A>, f: (a: A) => Result<B, E>): Result<NonEmptyArray<B>, NonEmptyArray<E>> => {
  const head = f(first);
  const tail = rest.map(f);
  const tailErrors = tail.flatMap((r) => (r.ok ? [] : [r.error]));
  if (!head.ok) return err([head.error, ...tailErrors]);
  const [error, ...errors] = tailErrors;
  return error === undefined ? ok([head.value, ...tail.flatMap((r) => (r.ok ? [r.value] : []))]) : err([error, ...errors]);
};

/** Each built-in capability `agent` is assigned, with its standard delegated permissions: what CAPABILITY_AUTHORITY would name. */
const suggestionsOf = (config: Pick<OnboardingConfig, "AGENT_CLIENT_SCOPES">, agent: AgentClientId): readonly DelegationSuggestion[] =>
  (config.AGENT_CLIENT_SCOPES[agent] ?? []).flatMap((capability) => {
    const delegable = delegableOf(capability);
    return delegable === undefined ? [] : [{ capability, permissions: delegable.standard }];
  });

/** The directory the configuration names, or why it names none. */
const directoryOf = (config: OnboardingConfig): Result<EntraDirectory, OnboardingRefusal> => {
  const tenant = config.ENTRA_TENANT_ID;
  const identities = config.ENTRA_AGENT_IDENTITIES;
  if (tenant === undefined) {
    return err({ kind: "entra-unconfigured", missing: identities === undefined ? ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] : ["ENTRA_TENANT_ID"] });
  }
  if (identities === undefined) return err({ kind: "entra-unconfigured", missing: ["ENTRA_AGENT_IDENTITIES"] });
  const directory = planEntraDirectory(config, tenant, identities);
  return directory.ok ? directory : err({ kind: "identity-config-invalid", faults: directory.error });
};

/** The delegation keys an intent needs: DELEGATED_SCOPE always, and DELEGATED_CLIENT_APPS to delegate. */
type DelegationKeys =
  | { readonly intent: "delegate"; readonly scope: DelegatedScope; readonly clients: NonEmptyArray<EntraClientId> }
  | { readonly intent: "offboard"; readonly scope: DelegatedScope };

/** The delegation keys the intent needs, or which of them are unset. */
const delegationKeysOf = (config: OnboardingConfig, intent: OnboardingIntent): Result<DelegationKeys, OnboardingRefusal> => {
  const scope = config.DELEGATED_SCOPE;
  const clients = config.DELEGATED_CLIENT_APPS;
  if (scope === undefined) {
    return err({ kind: "delegation-keys-missing", missing: clients === undefined && intent === "delegate" ? ["DELEGATED_SCOPE", "DELEGATED_CLIENT_APPS"] : ["DELEGATED_SCOPE"] });
  }
  if (intent === "offboard") return ok({ intent, scope });
  return clients === undefined ? err({ kind: "delegation-keys-missing", missing: ["DELEGATED_CLIENT_APPS"] }) : ok({ intent, scope, clients });
};

/** The agents the selection names, each a directory agent, or one refusal per agent the directory lacks. */
const selectedAgentsOf = (directory: EntraDirectory, selection: OnboardingSelection): Result<readonly AgentClientId[], NonEmptyArray<OnboardingRefusal>> => {
  if (selection.kind === "all") return ok([...directory.agents.keys()]);
  const agents = traverse(selection.agents, (raw): Result<AgentClientId, OnboardingRefusal> => {
    const agent = parseAgentClientId(raw);
    return agent.ok && directory.agents.has(agent.value) ? ok(agent.value) : err({ kind: "agent-unmapped", agent: raw });
  });
  return agents.ok ? ok([...new Set(agents.value)]) : agents;
};

/** One agent as the configuration reads it: its target's fixed part, and the capabilities delegated for it, if any. */
type ConfiguredAgent = {
  readonly base: Omit<OnboardingTarget, "delegation">;
  readonly delegated: NonEmptyArray<DelegatedCapability> | undefined;
};

/** One agent as the configuration reads it, or why it cannot be onboarded at all. */
const configuredAgentOf = (
  config: OnboardingConfig,
  catalog: CapabilityCatalog,
  directory: EntraDirectory,
  scope: DelegatedScope,
  agent: AgentClientId,
): Result<ConfiguredAgent, OnboardingRefusal> => {
  const audience = delegatedAudienceFor(directory, agent);
  if (!audience.ok) return err({ kind: "agent-unmapped", agent });
  // One pass over the assignment: a name the catalog lacks, or the capability with its mode.
  const assigned = (config.AGENT_CLIENT_SCOPES[agent] ?? []).map((capability) => ({ capability, scope: catalog.get(capability) }));
  const uncatalogued = nonEmpty(assigned.flatMap((a) => (a.scope === undefined ? [a.capability] : [])));
  if (uncatalogued !== undefined) return err({ kind: "assignment-uncatalogued", agent, capabilities: uncatalogued });
  const delegated = assigned.flatMap(({ capability, scope }): DelegatedCapability[] => {
    if (scope === undefined) return [];
    const grant = grantOf(scope);
    return grant.mode === "delegated" ? [{ capability, resource: resourceOf(scope), permissions: grant.permissions }] : [];
  });
  return ok({ base: { agent, tenant: directory.tenant, model: directory.model, audience: audience.value, scope }, delegated: nonEmpty(delegated) });
};

/**
 * One agent's target for the selection and the intent, `undefined` when
 * `all` skips it, or why it does not fit. A named agent must fit the intent:
 * delegate something to delegate, nothing to offboard (a named agent
 * delegating nothing is refused with `suggestions`). `all` delegating takes
 * every agent, each by what the configuration says of it; `all` offboarding
 * takes every agent that delegates nothing.
 */
const targetOf = (
  { base, delegated }: ConfiguredAgent,
  keys: DelegationKeys,
  selection: OnboardingSelection["kind"],
  suggestions: readonly DelegationSuggestion[],
): Result<OnboardingTarget | undefined, OnboardingRefusal> => {
  const offboarding: OnboardingTarget = { ...base, delegation: { kind: "offboard" } };
  if (keys.intent === "delegate") {
    if (delegated !== undefined) return ok({ ...base, delegation: { kind: "delegate", clients: keys.clients, capabilities: delegated } });
    return selection === "all" ? ok(offboarding) : err({ kind: "delegates-nothing", agent: base.agent, suggestions });
  }
  if (delegated === undefined) return ok(offboarding);
  return selection === "all"
    ? ok(undefined)
    : err({ kind: "still-delegates", agent: base.agent, capabilities: [delegated[0].capability, ...delegated.slice(1).map((d) => d.capability)] });
};

/**
 * The target of every selected agent, or every refusal. Named agents must each
 * be in the directory and fit the intent. `all` delegating plans every agent
 * of the directory, an agent that delegates nothing as offboarding (so the
 * command can report a delegation left behind); `all` offboarding plans the
 * agents that delegate nothing. Refused when the selection leaves no agent.
 */
export const onboardingTargetsOf = (
  config: OnboardingConfig,
  catalog: CapabilityCatalog,
  selection: OnboardingSelection,
  intent: OnboardingIntent,
): Result<NonEmptyArray<OnboardingTarget>, NonEmptyArray<OnboardingRefusal>> => {
  const directory = directoryOf(config);
  if (!directory.ok) return err([directory.error]);
  const keys = delegationKeysOf(config, intent);
  if (!keys.ok) return err([keys.error]);
  const agents = selectedAgentsOf(directory.value, selection);
  if (!agents.ok) return agents;
  const configured = agents.value.map((agent) => configuredAgentOf(config, catalog, directory.value, keys.value.scope, agent));
  const delegatesSomething = configured.some((agent) => agent.ok && agent.value.delegated !== undefined);
  if (selection.kind === "all" && intent === "offboard" && configured.every((agent) => agent.ok) && !delegatesSomething) return err([{ kind: "nothing-delegated" }]);
  const targets = configured.map((agent) =>
    agent.ok ? targetOf(agent.value, keys.value, selection.kind, suggestionsOf(config, agent.value.base.agent)) : agent,
  );
  const refused = nonEmpty(targets.flatMap((target) => (target.ok ? [] : [target.error])));
  if (refused !== undefined) return err(refused);
  const chosen = nonEmpty(targets.flatMap((target) => (target.ok && target.value !== undefined ? [target.value] : [])));
  return chosen === undefined ? err([{ kind: "no-agent-selected" }]) : ok(chosen);
};

/**
 * The delegated permissions the target's audience principal must hold on each
 * managed resource, sorted and without repeats: Graph's always carry
 * offline_access when it delegates anything; an offboarding target holds none.
 */
export const consentsOf = (target: OnboardingTarget): Readonly<Record<CapabilityResource, readonly string[]>> => {
  const capabilities = target.delegation.kind === "delegate" ? target.delegation.capabilities : [];
  const on = (resource: CapabilityResource): readonly string[] =>
    capabilities.filter((c) => c.resource === resource).flatMap((c) => c.permissions);
  return {
    graph: sortedUnique(capabilities.length === 0 ? [] : [OFFLINE_ACCESS, ...on("graph")]),
    dynamics: sortedUnique(on("dynamics")),
  };
};

// ── What Entra holds ─────────────────────────────────────────────────────────

/** A delegated scope an application exposes: the properties onboarding manages. The adapter keeps every other property as Entra holds it. */
export type ExposedScope = {
  readonly id: EntraPermissionId;
  readonly value: string;
  readonly adminOnly: boolean;
  readonly enabled: boolean;
};

/** A client pre-authorized on the audience for some of its scopes. */
export type PreAuthorization = { readonly appId: EntraClientId; readonly permissionIds: readonly EntraPermissionId[] };

/** One resource's entries in the application's required access: delegated (Scope) and application (Role) permissions. */
export type RequiredAccess = {
  readonly resourceAppId: EntraClientId;
  readonly resourceAccess: readonly { readonly id: EntraPermissionId; readonly type: "Scope" | "Role" }[];
};

/** The agent's delegated audience application as Entra holds it. */
export type ObservedApplication = {
  readonly objectId: EntraApplicationObjectId;
  readonly identifierUris: readonly string[];
  readonly accessTokenVersion: number | null;
  readonly scopes: readonly ExposedScope[];
  readonly preAuthorized: readonly PreAuthorization[];
  readonly requiredAccess: readonly RequiredAccess[];
};

/** A managed resource's service principal: its object id and the delegated permissions it publishes (value → id). */
export type ObservedResource = { readonly principalId: EntraServicePrincipalId; readonly published: ReadonlyMap<string, EntraPermissionId> };

/** A delegated permission grant's id, as Entra issued it: base64url, not a GUID. Built only by parseConsentId. */
export type ConsentId = Brand<string, "ConsentId">;

const CONSENT_ID = /^[A-Za-z0-9_-]+$/;

/** The one builder of ConsentId: a non-empty base64url string, so it is safe in a URL path. */
export const parseConsentId = (raw: unknown): Result<ConsentId, "consent-id-invalid"> =>
  typeof raw === "string" && CONSENT_ID.test(raw) ? ok(raw as ConsentId) : err("consent-id-invalid");

/** A consent the audience principal holds on one resource: its grant and its permissions. */
export type ObservedConsent = { readonly id: ConsentId; readonly scopes: readonly string[] };

/**
 * A blueprint's inheritable permissions on one resource: the ones it names,
 * or a rule of another kind (every permission granted, none), by its Graph
 * type. Onboarding declares only enumerated ones, so any other is replaced.
 */
export type InheritedScopes =
  | { readonly kind: "enumerated"; readonly scopes: readonly string[] }
  | { readonly kind: "other"; readonly type: string };

/** What Entra holds for one target, parsed by the adapter. */
export type ObservedDirectory = {
  readonly application: ObservedApplication | undefined;
  /** The audience's service principal, which consent is granted to. */
  readonly principal: EntraServicePrincipalId | undefined;
  readonly resources: ReadonlyMap<CapabilityResource, ObservedResource>;
  /** The tenant-wide (AllPrincipals) consent the audience principal holds on each managed resource. */
  readonly consents: ReadonlyMap<CapabilityResource, ObservedConsent>;
  /** Consents for one user (Principal) the audience principal holds on managed resources: never the configuration's, so each is revoked. */
  readonly userConsents: readonly (ObservedConsent & { readonly resource: CapabilityResource })[];
  /** The blueprint's inheritable permissions on each managed resource; read under agent-id only, empty under app-registration. */
  readonly inheritable: ReadonlyMap<CapabilityResource, InheritedScopes>;
};

// ── The plan ─────────────────────────────────────────────────────────────────

/**
 * What a configure-audience change corrects on a delegating audience. The
 * adapter writes exactly these: the identifier URI added, v2 tokens set, or
 * the managed scope (admin consent only, enabled) written over the one with
 * its id, or added.
 */
export type AudienceFix = "identifier-uri" | "token-version" | "scope-created" | "scope-admin-only" | "scope-enabled";

/** The managed scope a change names: its id and value. As configured it is always admin consent only. */
export type ManagedScope = { readonly id: EntraPermissionId; readonly value: string };

/**
 * One change to Entra: what it sets and what it changes, for the operator.
 * A change to a collection Graph replaces whole (scopes, pre-authorizations,
 * required access) names only the managed part; the adapter reads the
 * collection fresh and merges it (preAuthorizedWith, requiredAccessWith), so
 * an entry written by anyone else between the plan and the write is kept.
 */
export type OnboardingChange =
  | {
      readonly kind: "configure-audience";
      readonly application: EntraApplicationObjectId;
      /** The identifier URI the audience exposes its scope under; written when `fixes` names it. */
      readonly identifierUri: string;
      /** The managed scope, written admin consent only and enabled; every other scope is kept as Entra holds it. */
      readonly scope: ManagedScope;
      readonly fixes: NonEmptyArray<AudienceFix>;
    }
  | {
      /** Offboarding: the managed scope disabled, every other property kept. */
      readonly kind: "disable-scope";
      readonly application: EntraApplicationObjectId;
      readonly scope: ManagedScope;
    }
  | {
      readonly kind: "pre-authorize";
      readonly application: EntraApplicationObjectId;
      /** The scope whose pre-authorized clients this sets: exactly `clients`, every other scope's left as they are. */
      readonly scopeId: EntraPermissionId;
      readonly clients: readonly EntraClientId[];
      readonly added: readonly EntraClientId[];
      readonly removed: readonly EntraClientId[];
    }
  | {
      readonly kind: "declare-required-access";
      readonly application: EntraApplicationObjectId;
      /** Each managed resource's delegated (Scope) entries, exactly; its Role entries and every other resource are kept. */
      readonly delegated: Readonly<Record<CapabilityResource, readonly EntraPermissionId[]>>;
      readonly resources: NonEmptyArray<CapabilityResource>;
    }
  | {
      readonly kind: "grant-consent";
      readonly resource: CapabilityResource;
      readonly principal: EntraServicePrincipalId;
      readonly resourcePrincipal: EntraServicePrincipalId;
      readonly scopes: NonEmptyArray<string>;
    }
  | {
      readonly kind: "set-consent";
      readonly resource: CapabilityResource;
      readonly consent: ConsentId;
      readonly scopes: NonEmptyArray<string>;
      readonly added: readonly string[];
      readonly removed: readonly string[];
    }
  | {
      readonly kind: "revoke-consent";
      readonly resource: CapabilityResource;
      readonly consent: ConsentId;
      /** Whether the grant is tenant-wide, or one user's. */
      readonly grantedTo: "all-users" | "one-user";
      readonly removed: readonly string[];
    }
  | {
      readonly kind: "declare-inheritable";
      readonly application: EntraApplicationObjectId;
      readonly resource: CapabilityResource;
      readonly scopes: NonEmptyArray<string>;
      /** Whether the blueprint already holds a rule for the resource (replaced) or holds none (created). */
      readonly exists: boolean;
    }
  | { readonly kind: "withdraw-inheritable"; readonly application: EntraApplicationObjectId; readonly resource: CapabilityResource };

/** Why a target cannot be planned against what Entra holds. */
export type OnboardingFault =
  | { readonly kind: "audience-application-missing"; readonly audience: EntraClientId }
  | { readonly kind: "audience-principal-missing"; readonly audience: EntraClientId }
  | { readonly kind: "resource-principal-missing"; readonly resource: CapabilityResource }
  | { readonly kind: "permission-unpublished"; readonly resource: CapabilityResource; readonly permissions: NonEmptyArray<string> };

/** The changes that make Entra agree with the target, in the order they apply; empty when it already does. */
export type OnboardingPlan = readonly OnboardingChange[];

const sortedUnique = <T extends string>(xs: readonly T[]): readonly T[] => [...new Set(xs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const [x, y] = [sortedUnique(a), sortedUnique(b)];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const minus = <T extends string>(a: readonly T[], b: readonly T[]): readonly T[] => sortedUnique(a.filter((v) => !b.includes(v)));

/** The identifier URI every delegated audience exposes its scope under. */
export const audienceUriOf = (audience: EntraClientId): string => `api://${audience}`;

/** Whether `uris` holds `uri`, compared as Entra does: without regard to letter case. */
export const holdsIdentifierUri = (uris: readonly string[], uri: string): boolean => uris.some((held) => held.toLowerCase() === uri.toLowerCase());

/** Delegating: the change, if the identifier URI, the token version or the scope `scopeId` names (held, or to create) differs from the target. */
const delegatingAudienceChangeOf = (target: OnboardingTarget, app: ObservedApplication, scopeId: EntraPermissionId): OnboardingChange | undefined => {
  const held = app.scopes.find((scope) => scope.id === scopeId);
  const [first, ...rest]: readonly AudienceFix[] = [
    ...(holdsIdentifierUri(app.identifierUris, audienceUriOf(target.audience)) ? [] : (["identifier-uri"] as const)),
    ...(app.accessTokenVersion === 2 ? [] : (["token-version"] as const)),
    ...(held === undefined ? (["scope-created"] as const) : []),
    ...(held !== undefined && !held.adminOnly ? (["scope-admin-only"] as const) : []),
    ...(held !== undefined && !held.enabled ? (["scope-enabled"] as const) : []),
  ];
  return first === undefined
    ? undefined
    : {
        kind: "configure-audience",
        application: app.objectId,
        identifierUri: audienceUriOf(target.audience),
        scope: { id: scopeId, value: target.scope },
        fixes: [first, ...rest],
      };
};

/** Offboarding: the change disabling the held scope, if it is enabled. A scope never exposed needs nothing. */
const disableScopeChangeOf = (app: ObservedApplication, held: ExposedScope | undefined): OnboardingChange | undefined =>
  held?.enabled === true ? { kind: "disable-scope", application: app.objectId, scope: { id: held.id, value: held.value } } : undefined;

/**
 * `held` with exactly `clients` pre-authorized for `scopeId`: a client in
 * `clients` gains it, any other loses it (and an entry left with no scope is
 * dropped), every other scope's pre-authorizations as they are. Pure; the
 * adapter applies it to the collection it reads just before writing.
 */
export const preAuthorizedWith = (
  held: readonly PreAuthorization[],
  scopeId: EntraPermissionId,
  clients: readonly EntraClientId[],
): readonly PreAuthorization[] => {
  const kept = held
    .map((entry) => ({
      appId: entry.appId,
      permissionIds: clients.includes(entry.appId) ? sortedUnique([...entry.permissionIds, scopeId]) : entry.permissionIds.filter((id) => id !== scopeId),
    }))
    .filter((entry) => entry.permissionIds.length > 0);
  const fresh = clients.filter((appId) => !held.some((entry) => entry.appId === appId)).map((appId) => ({ appId, permissionIds: [scopeId] }));
  return [...kept, ...fresh];
};

/**
 * `held` with each managed resource's delegated (Scope) entries exactly
 * `delegated`: its Role entries kept, a managed resource left with no entry
 * dropped, every other resource as it is. Pure; the adapter applies it to the
 * collection it reads just before writing.
 */
export const requiredAccessWith = (
  held: readonly RequiredAccess[],
  delegated: Readonly<Record<CapabilityResource, readonly EntraPermissionId[]>>,
): readonly RequiredAccess[] => {
  const rolesOf = (resourceAppId: EntraClientId) =>
    held.filter((entry) => entry.resourceAppId === resourceAppId).flatMap((entry) => entry.resourceAccess.filter((access) => access.type === "Role"));
  const managed = MANAGED_RESOURCES.flatMap((resource): RequiredAccess[] => {
    const resourceAccess = [...rolesOf(ENTRA_RESOURCE_APPS[resource]), ...delegated[resource].map((id) => ({ id, type: "Scope" as const }))];
    return resourceAccess.length === 0 ? [] : [{ resourceAppId: ENTRA_RESOURCE_APPS[resource], resourceAccess }];
  });
  return [...held.filter((entry) => !isManagedResourceApp(entry.resourceAppId)), ...managed];
};

/** The change pre-authorizing exactly the target's clients for `scopeId`, if the application's differ. */
const preAuthorizeChangeOf = (target: OnboardingTarget, app: ObservedApplication, scopeId: EntraPermissionId): OnboardingChange | undefined => {
  const clients: readonly EntraClientId[] = target.delegation.kind === "delegate" ? target.delegation.clients : [];
  const holding = app.preAuthorized.filter((entry) => entry.permissionIds.includes(scopeId)).map((entry) => entry.appId);
  const added = minus(clients, holding);
  const removed = minus(holding, clients);
  return added.length === 0 && removed.length === 0 ? undefined : { kind: "pre-authorize", application: app.objectId, scopeId, clients, added, removed };
};

/**
 * What one managed resource's tenant-wide consent must hold: nothing, or
 * exactly these permissions, each published by the resource's principal.
 */
type DesiredConsent =
  | { readonly kind: "none" }
  | {
      readonly kind: "exactly";
      readonly scopes: NonEmptyArray<string>;
      readonly ids: NonEmptyArray<EntraPermissionId>;
      readonly resourcePrincipal: EntraServicePrincipalId;
    };

/**
 * Each managed resource's desired consent, or every resource fault: a
 * resource with permissions to consent and no service principal, or one not
 * publishing a permission. The one check of either.
 */
const desiredConsentOf = (
  resource: CapabilityResource,
  permissions: readonly string[],
  observed: ObservedDirectory,
): Result<DesiredConsent, NonEmptyArray<OnboardingFault>> => {
  const scopes = nonEmpty(permissions);
  if (scopes === undefined) return ok({ kind: "none" });
  const published = observed.resources.get(resource);
  if (published === undefined) return err([{ kind: "resource-principal-missing", resource }]);
  const ids = traverse(scopes, (permission) => {
    const id = published.published.get(permission);
    return id === undefined ? err(permission) : ok(id);
  });
  return ids.ok
    ? ok({ kind: "exactly", scopes, ids: ids.value, resourcePrincipal: published.principalId })
    : err([{ kind: "permission-unpublished", resource, permissions: ids.error }]);
};

type DesiredConsents = Readonly<Record<CapabilityResource, DesiredConsent>>;

/** Every managed resource's desired consent, or every resource's faults. */
const desiredConsentsOf = (
  consents: Readonly<Record<CapabilityResource, readonly string[]>>,
  observed: ObservedDirectory,
): Result<DesiredConsents, NonEmptyArray<OnboardingFault>> => {
  const graph = desiredConsentOf("graph", consents.graph, observed);
  const dynamics = desiredConsentOf("dynamics", consents.dynamics, observed);
  if (!graph.ok) return err(dynamics.ok ? graph.error : [graph.error[0], ...graph.error.slice(1), ...dynamics.error]);
  if (!dynamics.ok) return dynamics;
  return ok({ graph: graph.value, dynamics: dynamics.value });
};

const idsOf = (desired: DesiredConsent): readonly EntraPermissionId[] => (desired.kind === "exactly" ? desired.ids : []);

const scopesOf = (desired: DesiredConsent): readonly string[] => (desired.kind === "exactly" ? desired.scopes : []);

/** The change declaring each managed resource's delegated entries exactly as the desired consents, if the application's differ. */
const requiredAccessChangeOf = (app: ObservedApplication, desired: DesiredConsents): OnboardingChange | undefined => {
  const delegated = { graph: idsOf(desired.graph), dynamics: idsOf(desired.dynamics) };
  const scopesNow = (resource: CapabilityResource) =>
    app.requiredAccess
      .filter((entry) => entry.resourceAppId === ENTRA_RESOURCE_APPS[resource])
      .flatMap((entry) => entry.resourceAccess)
      .filter((access) => access.type === "Scope")
      .map((access) => access.id);
  const changed = nonEmpty(MANAGED_RESOURCES.filter((resource) => !sameSet(scopesNow(resource), delegated[resource])));
  return changed === undefined ? undefined : { kind: "declare-required-access", application: app.objectId, delegated, resources: changed };
};

/** The consent change for one managed resource, if the tenant-wide consent `principal` holds differs from `desired`. */
const consentChangeOf = (
  resource: CapabilityResource,
  desired: DesiredConsent,
  held: ObservedConsent | undefined,
  principal: EntraServicePrincipalId,
): OnboardingChange | undefined => {
  const wanted = scopesOf(desired);
  if (held === undefined) {
    return desired.kind === "exactly" ? { kind: "grant-consent", resource, principal, resourcePrincipal: desired.resourcePrincipal, scopes: desired.scopes } : undefined;
  }
  if (sameSet(held.scopes, wanted)) return undefined;
  const removed = minus(held.scopes, wanted);
  return desired.kind === "exactly"
    ? { kind: "set-consent", resource, consent: held.id, scopes: desired.scopes, added: minus(wanted, held.scopes), removed }
    : { kind: "revoke-consent", resource, consent: held.id, grantedTo: "all-users", removed };
};

/** The inheritance change for one managed resource under agent-id, if the blueprint's inheritable permissions differ from `wanted`. */
const inheritChangeOf = (
  app: ObservedApplication,
  resource: CapabilityResource,
  wanted: readonly string[],
  observed: ObservedDirectory,
): OnboardingChange | undefined => {
  const held = observed.inheritable.get(resource);
  const scopes = nonEmpty(wanted);
  if (scopes === undefined) return held === undefined ? undefined : { kind: "withdraw-inheritable", application: app.objectId, resource };
  if (held?.kind === "enumerated" && sameSet(held.scopes, wanted)) return undefined;
  return { kind: "declare-inheritable", application: app.objectId, resource, scopes, exists: held !== undefined };
};

/**
 * Every tenant-wide consent change, every one-user consent revoked, then
 * under agent-id every inheritance change, over the managed resources. With
 * no audience principal there is no consent to change (none can be held),
 * and planOnboarding has already refused a delegating target without one.
 */
const grantChangesOf = (
  target: OnboardingTarget,
  app: ObservedApplication,
  desired: DesiredConsents,
  observed: ObservedDirectory,
): readonly OnboardingChange[] => {
  const principal = observed.principal;
  const consentChanges = principal === undefined
    ? []
    : MANAGED_RESOURCES.map((resource) => consentChangeOf(resource, desired[resource], observed.consents.get(resource), principal));
  const userConsentRevocations = observed.userConsents.map(
    (consent): OnboardingChange => ({ kind: "revoke-consent", resource: consent.resource, consent: consent.id, grantedTo: "one-user", removed: consent.scopes }),
  );
  const inheritChanges = target.model === "agent-id"
    ? MANAGED_RESOURCES.map((resource) => inheritChangeOf(app, resource, scopesOf(desired[resource]), observed))
    : [];
  return [...consentChanges, ...userConsentRevocations, ...inheritChanges].filter((change) => change !== undefined);
};

/**
 * The changes that make Entra agree with `target`, in the order they apply,
 * or the faults that stop it: the audience application is checked first (no
 * other fault is reported without it), then its principal and every
 * resource. `newScopeId` names the scope when the application exposes none
 * with the target's value yet (the shell draws it at random, once per agent,
 * so a scope created and planned again under a stale read is the same).
 *
 * Delegating, the scope is exposed before a client is pre-authorized for it;
 * offboarding, every client's pre-authorization is withdrawn before the scope
 * is disabled. Required access, then consent, then inheritance follow.
 */
export const planOnboarding = (
  target: OnboardingTarget,
  observed: ObservedDirectory,
  newScopeId: EntraPermissionId,
): Result<OnboardingPlan, NonEmptyArray<OnboardingFault>> => {
  const app = observed.application;
  if (app === undefined) return err([{ kind: "audience-application-missing", audience: target.audience }]);
  const principalFault: OnboardingFault | undefined =
    observed.principal === undefined && target.delegation.kind === "delegate" ? { kind: "audience-principal-missing", audience: target.audience } : undefined;
  const desired = desiredConsentsOf(consentsOf(target), observed);
  if (!desired.ok) return err(principalFault === undefined ? desired.error : [principalFault, ...desired.error]);
  if (principalFault !== undefined) return err([principalFault]);
  const held = app.scopes.find((scope) => scope.value === target.scope);
  const scopeId = held?.id ?? newScopeId;
  const ordered = target.delegation.kind === "delegate"
    ? [delegatingAudienceChangeOf(target, app, scopeId), preAuthorizeChangeOf(target, app, scopeId)]
    : [held === undefined ? undefined : preAuthorizeChangeOf(target, app, held.id), disableScopeChangeOf(app, held)];
  const changes = [...ordered, requiredAccessChangeOf(app, desired.value), ...grantChangesOf(target, app, desired.value, observed)];
  return ok(changes.filter((change) => change !== undefined));
};

// ── Descriptions (for the operator; never a token, only ids and names) ───────

const list = (xs: readonly string[]): string => xs.join(", ");

/** What a change adds and what it removes, each named only when it names something. */
const addedAndRemoved = (add: string, added: readonly string[], remove: string, removed: readonly string[]): string =>
  [added.length > 0 ? `${add} ${list(added)}` : "", removed.length > 0 ? `${remove} ${list(removed)}` : ""].filter((part) => part !== "").join("; ");

/** One change, as the operator reads it in a plan. */
export const describeChange = (change: OnboardingChange): string =>
  match(change)
    .with({ kind: "configure-audience" }, (c) => `audience application: ${list(c.fixes.map(describeFix))}`)
    .with({ kind: "disable-scope" }, () => "audience application: disable the scope")
    .with({ kind: "pre-authorize" }, (c) => addedAndRemoved("pre-authorize", c.added, "stop pre-authorizing", c.removed))
    .with({ kind: "declare-required-access" }, (c) => `required access: declare exactly the delegated permissions on ${list(c.resources)}`)
    .with({ kind: "grant-consent" }, (c) => `consent on ${c.resource}: grant ${list(c.scopes)} (all users)`)
    .with({ kind: "set-consent" }, (c) => `consent on ${c.resource}: ${addedAndRemoved("add", c.added, "remove", c.removed)}`)
    .with({ kind: "revoke-consent", grantedTo: "all-users" }, (c) => `consent on ${c.resource}: revoke (${list(c.removed)})`)
    .with({ kind: "revoke-consent", grantedTo: "one-user" }, (c) => `consent on ${c.resource} for one user: revoke (${list(c.removed)})`)
    .with({ kind: "declare-inheritable" }, (c) => `inheritable on ${c.resource}: exactly ${list(c.scopes)}`)
    .with({ kind: "withdraw-inheritable" }, (c) => `inheritable on ${c.resource}: withdraw`)
    .exhaustive();

const describeFix = (fix: AudienceFix): string =>
  match(fix)
    .with("identifier-uri", () => "add its api:// identifier URI")
    .with("token-version", () => "issue v2 tokens")
    .with("scope-created", () => "expose the delegated scope")
    .with("scope-admin-only", () => "make the scope admin consent only")
    .with("scope-enabled", () => "enable the scope")
    .exhaustive();

/** One fault, naming what is missing and where to look. */
export const describeFault = (fault: OnboardingFault): string =>
  match(fault)
    .with({ kind: "audience-application-missing" }, (f) => `no application with client id ${f.audience} (the agent's delegated audience) in this tenant`)
    .with({ kind: "audience-principal-missing" }, (f) => `the application ${f.audience} has no service principal in this tenant to hold consent`)
    .with({ kind: "resource-principal-missing" }, (f) => `the ${f.resource} resource has no service principal in this tenant (is the service provisioned?)`)
    .with({ kind: "permission-unpublished" }, (f) => `the ${f.resource} resource publishes no delegated permission named ${list(f.permissions)}`)
    .exhaustive();

/** One refusal, naming the keys or agents to fix. */
export const describeRefusal = (refusal: OnboardingRefusal): string =>
  match(refusal)
    .with({ kind: "entra-unconfigured" }, (r) => `the host configures no Entra leg: set ${list(r.missing)}`)
    .with({ kind: "identity-config-invalid" }, (r) => `the host's identity configuration is invalid (${list(r.faults.map((f) => f.kind))}): its boot would refuse it too`)
    .with({ kind: "delegation-keys-missing" }, (r) => `onboarding needs ${list(r.missing)}, the keys the host delegates with`)
    .with({ kind: "agent-unmapped" }, (r) => `'${r.agent}' is not an agent client of this host's directory (AGENT_CLIENT_MAP, ENTRA_AGENT_IDENTITIES)`)
    .with({ kind: "assignment-uncatalogued" }, (r) =>
      `'${r.agent}' is assigned ${list(r.capabilities)}, which this command's capability catalog lacks: onboarding would strip whatever they delegate. ` +
      "A host booting with its own catalog onboards through runFugueOnboardAgent({ catalog }) from @fuguejs/host; otherwise remove the stray names from AGENT_CLIENT_SCOPES")
    .with({ kind: "delegates-nothing" }, (r) =>
      `the configuration delegates no capability for '${r.agent}': mark its capabilities delegated in CAPABILITY_AUTHORITY first` +
      (r.suggestions.length === 0
        ? ""
        : ` by merging these entries into it (each applies to every agent assigned the capability): ${JSON.stringify(Object.fromEntries(r.suggestions.map((s) => [s.capability, { authority: "delegated", permissions: s.permissions }])))}`))
    .with({ kind: "still-delegates" }, (r) =>
      `the configuration still delegates ${list(r.capabilities)} for '${r.agent}': mark them app in CAPABILITY_AUTHORITY (for every agent assigned them), ` +
      "or take them from this agent's realm assignment and AGENT_CLIENT_SCOPES (no access at all), before offboarding")
    .with({ kind: "no-agent-selected" }, () => "every agent the configuration names still delegates: none to offboard")
    .with({ kind: "nothing-delegated" }, () =>
      "the configuration delegates nothing for any agent: is CAPABILITY_AUTHORITY set? --all --offboard would withdraw every agent's delegation; name each agent with --agent to mean it")
    .exhaustive();
