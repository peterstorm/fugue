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
 * consent, no required delegated access and nothing inheritable.
 *
 * The managed resources are Graph and Dataverse, the two the host brokers.
 * On those, consent and inheritance are made exact: a permission the
 * configuration does not name is removed, because the audience's principal
 * could otherwise be issued it. Every other resource is left as it is.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { parseAgentClientId, type AgentClientId } from "./auth.js";
import { delegatedAudienceFor, planEntraDirectory } from "./authority-legs.js";
import { delegableOf, grantOf, resourceOf, type CapabilityName } from "./capability-catalog.js";
import type { OnboardingConfig } from "./config.js";
import type {
  CapabilityCatalog,
  CapabilityResource,
  DelegatedPermissions,
  DelegatedScope,
  EntraClientId,
  EntraDirectory,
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

/** The resources onboarding manages, in the order it plans them. */
export const MANAGED_RESOURCES: readonly CapabilityResource[] = ["graph", "dynamics"];

/** On-behalf-of asks for a refresh credential (D8 a); Graph publishes the permission that allows it. */
const OFFLINE_ACCESS = "offline_access";

const isManagedResourceApp = (app: string): boolean => MANAGED_RESOURCES.some((resource) => ENTRA_RESOURCE_APPS[resource] === app);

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

/** Which agents to onboard: the ones named, or every agent of the directory the intent applies to. */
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
  | { readonly kind: "delegates-nothing"; readonly agent: AgentClientId; readonly suggestions: readonly DelegationSuggestion[] }
  | { readonly kind: "still-delegates"; readonly agent: AgentClientId; readonly capabilities: NonEmptyArray<CapabilityName> }
  | { readonly kind: "no-agent-selected"; readonly intent: OnboardingIntent };

const nonEmpty = <T>(xs: readonly T[]): NonEmptyArray<T> | undefined => {
  const [first, ...rest] = xs;
  return first === undefined ? undefined : [first, ...rest];
};

/**
 * The capabilities `agent` is assigned (AGENT_CLIENT_SCOPES) that the catalog
 * marks delegated, in assignment order. An assigned name the catalog lacks
 * grants nothing (the boot warns it) and is skipped.
 */
export const delegatedCapabilitiesOf = (
  config: Pick<OnboardingConfig, "AGENT_CLIENT_SCOPES">,
  catalog: CapabilityCatalog,
  agent: AgentClientId,
): readonly DelegatedCapability[] =>
  (config.AGENT_CLIENT_SCOPES[agent] ?? []).flatMap((capability) => {
    const scope = catalog.get(capability);
    if (scope === undefined) return [];
    const grant = grantOf(scope);
    return grant.mode === "delegated" ? [{ capability, resource: resourceOf(scope), permissions: grant.permissions }] : [];
  });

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
  if (tenant === undefined || identities === undefined) {
    const missing = nonEmpty([
      ...(tenant === undefined ? (["ENTRA_TENANT_ID"] as const) : []),
      ...(identities === undefined ? (["ENTRA_AGENT_IDENTITIES"] as const) : []),
    ]);
    return err({ kind: "entra-unconfigured", missing: missing ?? ["ENTRA_TENANT_ID"] });
  }
  const directory = planEntraDirectory(config, tenant, identities);
  return directory.ok ? directory : err({ kind: "identity-config-invalid", faults: directory.error });
};

/** The delegation keys the intent needs: DELEGATED_SCOPE always, DELEGATED_CLIENT_APPS to delegate. */
const delegationKeysOf = (
  config: OnboardingConfig,
  intent: OnboardingIntent,
): Result<{ readonly scope: DelegatedScope; readonly clients: NonEmptyArray<EntraClientId> | undefined }, OnboardingRefusal> => {
  const scope = config.DELEGATED_SCOPE;
  const clients = config.DELEGATED_CLIENT_APPS;
  const missing = nonEmpty([
    ...(scope === undefined ? (["DELEGATED_SCOPE"] as const) : []),
    ...(clients === undefined && intent === "delegate" ? (["DELEGATED_CLIENT_APPS"] as const) : []),
  ]);
  if (missing !== undefined || scope === undefined) return err({ kind: "delegation-keys-missing", missing: missing ?? ["DELEGATED_SCOPE"] });
  return ok({ scope, clients });
};

/** The agents the selection names, each a directory agent, or one refusal per agent the directory lacks. */
const selectedAgentsOf = (directory: EntraDirectory, selection: OnboardingSelection): Result<readonly AgentClientId[], NonEmptyArray<OnboardingRefusal>> => {
  if (selection.kind === "all") return ok([...directory.agents.keys()]);
  const parsed = selection.agents.map((raw) => {
    const agent = parseAgentClientId(raw);
    return agent.ok && directory.agents.has(agent.value) ? ok(agent.value) : err<OnboardingRefusal>({ kind: "agent-unmapped", agent: raw });
  });
  const refused = nonEmpty(parsed.flatMap((agent) => (agent.ok ? [] : [agent.error])));
  return refused === undefined ? ok([...new Set(parsed.flatMap((agent) => (agent.ok ? [agent.value] : [])))]) : err(refused);
};

/** One agent's target under the intent; `undefined` when `all` selected it and the intent does not apply to it. */
const targetOf = (
  config: OnboardingConfig,
  catalog: CapabilityCatalog,
  directory: EntraDirectory,
  keys: { readonly scope: DelegatedScope; readonly clients: NonEmptyArray<EntraClientId> | undefined },
  agent: AgentClientId,
  intent: OnboardingIntent,
): Result<OnboardingTarget, OnboardingRefusal> => {
  const audience = delegatedAudienceFor(directory, agent);
  if (!audience.ok) return err({ kind: "agent-unmapped", agent });
  const base = { agent, tenant: directory.tenant, model: directory.model, audience: audience.value, scope: keys.scope };
  const delegated = nonEmpty(delegatedCapabilitiesOf(config, catalog, agent));
  if (intent === "offboard") {
    return delegated === undefined
      ? ok({ ...base, delegation: { kind: "offboard" } })
      : err({ kind: "still-delegates", agent, capabilities: [delegated[0].capability, ...delegated.slice(1).map((d) => d.capability)] });
  }
  if (delegated === undefined || keys.clients === undefined) {
    return err({ kind: "delegates-nothing", agent, suggestions: suggestionsOf(config, agent) });
  }
  return ok({ ...base, delegation: { kind: "delegate", clients: keys.clients, capabilities: delegated } });
};

/**
 * The target of every selected agent, or every refusal. Named agents must each
 * be in the directory and fit the intent: delegating something to delegate,
 * nothing to offboard. `all` takes every directory agent the intent fits and
 * skips the rest; it is refused only when that leaves none.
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
  const targets = agents.value.map((agent) => targetOf(config, catalog, directory.value, keys.value, agent, intent));
  const refused = selection.kind === "agents" ? nonEmpty(targets.flatMap((target) => (target.ok ? [] : [target.error]))) : undefined;
  if (refused !== undefined) return err(refused);
  const chosen = nonEmpty(targets.flatMap((target) => (target.ok ? [target.value] : [])));
  return chosen === undefined ? err([{ kind: "no-agent-selected", intent }]) : ok(chosen);
};

/**
 * The delegated permissions the target's audience principal must hold on each
 * managed resource, sorted and without repeats: Graph's always carry
 * offline_access when it delegates anything; an offboarding target holds none.
 */
export const consentsOf = (target: OnboardingTarget): ReadonlyMap<CapabilityResource, readonly string[]> => {
  const capabilities = target.delegation.kind === "delegate" ? target.delegation.capabilities : [];
  const on = (resource: CapabilityResource): readonly string[] =>
    capabilities.filter((c) => c.resource === resource).flatMap((c) => c.permissions);
  const graph = capabilities.length === 0 ? [] : [OFFLINE_ACCESS, ...on("graph")];
  return new Map(MANAGED_RESOURCES.map((resource) => [resource, sortedUnique(resource === "graph" ? graph : on(resource))] as const));
};

// ── What Entra holds ─────────────────────────────────────────────────────────

/** An Entra JSON object as read, every field kept, so writing a collection back changes no member onboarding does not manage. */
export type WireObject = Readonly<Record<string, unknown>>;

/** A delegated scope the audience application exposes. */
export type ExposedScope = {
  readonly id: string;
  readonly value: string;
  readonly adminOnly: boolean;
  readonly enabled: boolean;
  readonly wire: WireObject;
};

/** A client pre-authorized on the audience for some of its scopes (by id). */
export type PreAuthorization = { readonly appId: string; readonly permissionIds: readonly string[] };

/** One resource's entries in the application's required access: delegated (Scope) and application (Role) permission ids. */
export type RequiredAccess = {
  readonly resourceAppId: string;
  readonly resourceAccess: readonly { readonly id: string; readonly type: "Scope" | "Role" }[];
};

/** The agent's delegated audience application as Entra holds it. */
export type ObservedApplication = {
  readonly objectId: string;
  readonly identifierUris: readonly string[];
  readonly accessTokenVersion: number | null;
  readonly scopes: readonly ExposedScope[];
  readonly preAuthorized: readonly PreAuthorization[];
  readonly requiredAccess: readonly RequiredAccess[];
};

/** A managed resource's service principal: its object id and the delegated permissions it publishes (value → id). */
export type ObservedResource = { readonly principalId: string; readonly published: ReadonlyMap<string, string> };

/** A tenant-wide (AllPrincipals) consent the audience principal holds on one resource. */
export type ObservedConsent = { readonly id: string; readonly scopes: readonly string[] };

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
  /** The audience's service principal object id, which consent is granted to. */
  readonly principal: string | undefined;
  readonly resources: ReadonlyMap<CapabilityResource, ObservedResource>;
  readonly consents: ReadonlyMap<CapabilityResource, ObservedConsent>;
  /** Keyed by resource application id; read under agent-id only, empty under app-registration. */
  readonly inheritable: ReadonlyMap<string, InheritedScopes>;
};

// ── The plan ─────────────────────────────────────────────────────────────────

/** What a configure-audience change corrects on the application. */
export type AudienceFix = "identifier-uri" | "token-version" | "scope-created" | "scope-admin-only" | "scope-enabled" | "scope-disabled";

/** One change to Entra, carrying everything its write needs and what it changes, for the operator. */
export type OnboardingChange =
  | {
      readonly kind: "configure-audience";
      readonly application: string;
      readonly identifierUris: readonly string[];
      readonly accessTokenVersion: number | null;
      readonly scopes: readonly WireObject[];
      readonly fixes: NonEmptyArray<AudienceFix>;
    }
  | {
      readonly kind: "pre-authorize";
      readonly application: string;
      readonly preAuthorized: readonly PreAuthorization[];
      readonly added: readonly string[];
      readonly removed: readonly string[];
    }
  | {
      readonly kind: "declare-required-access";
      readonly application: string;
      readonly requiredAccess: readonly RequiredAccess[];
      readonly resources: NonEmptyArray<CapabilityResource>;
    }
  | {
      readonly kind: "grant-consent";
      readonly resource: CapabilityResource;
      readonly principal: string;
      readonly resourcePrincipal: string;
      readonly scopes: NonEmptyArray<string>;
    }
  | {
      readonly kind: "set-consent";
      readonly resource: CapabilityResource;
      readonly consent: string;
      readonly scopes: NonEmptyArray<string>;
      readonly added: readonly string[];
      readonly removed: readonly string[];
    }
  | { readonly kind: "revoke-consent"; readonly resource: CapabilityResource; readonly consent: string; readonly removed: readonly string[] }
  | {
      readonly kind: "declare-inheritable";
      readonly application: string;
      readonly resource: CapabilityResource;
      readonly scopes: NonEmptyArray<string>;
      readonly exists: boolean;
    }
  | { readonly kind: "withdraw-inheritable"; readonly application: string; readonly resource: CapabilityResource };

/** Why a target cannot be planned against what Entra holds. */
export type OnboardingFault =
  | { readonly kind: "audience-application-missing"; readonly audience: EntraClientId }
  | { readonly kind: "audience-principal-missing"; readonly audience: EntraClientId }
  | { readonly kind: "resource-principal-missing"; readonly resource: CapabilityResource }
  | { readonly kind: "permission-unpublished"; readonly resource: CapabilityResource; readonly permissions: NonEmptyArray<string> };

/** The changes that make Entra agree with the target, in the order they apply; empty when it already does. */
export type OnboardingPlan = readonly OnboardingChange[];

const sortedUnique = (xs: readonly string[]): readonly string[] => [...new Set(xs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const [x, y] = [sortedUnique(a), sortedUnique(b)];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const minus = (a: readonly string[], b: readonly string[]): readonly string[] => sortedUnique(a.filter((v) => !b.includes(v)));

/** The identifier URI every delegated audience exposes its scope under. */
export const audienceUriOf = (audience: EntraClientId): string => `api://${audience}`;

/** The wire form of the scope a target exposes: what it was, with the properties onboarding manages set. */
const exposedScopeWire = (target: OnboardingTarget, id: string, existing: ExposedScope | undefined): WireObject => ({
  adminConsentDisplayName: `Let ${target.agent} act for the signed-in user`,
  adminConsentDescription: `Lets the agent ${target.agent} act on behalf of the signed-in user, with that user's own rights.`,
  ...existing?.wire,
  id,
  value: target.scope,
  type: "Admin",
  isEnabled: target.delegation.kind === "delegate",
});

/** The configure-audience change, if the application's identifier URI, token version or scope differs from the target. */
const audienceChangeOf = (target: OnboardingTarget, app: ObservedApplication, scopeId: string | undefined): OnboardingChange | undefined => {
  const delegating = target.delegation.kind === "delegate";
  const existing = app.scopes.find((scope) => scope.value === target.scope);
  const uri = audienceUriOf(target.audience);
  const fixes: AudienceFix[] = [];
  if (delegating && !app.identifierUris.includes(uri)) fixes.push("identifier-uri");
  if (delegating && app.accessTokenVersion !== 2) fixes.push("token-version");
  if (delegating && existing === undefined) fixes.push("scope-created");
  if (delegating && existing !== undefined && !existing.adminOnly) fixes.push("scope-admin-only");
  if (delegating && existing !== undefined && !existing.enabled) fixes.push("scope-enabled");
  if (!delegating && existing?.enabled === true) fixes.push("scope-disabled");
  const [first, ...rest] = fixes;
  if (first === undefined || scopeId === undefined) return undefined;
  const scopes = existing === undefined
    ? [...app.scopes.map((scope) => scope.wire), exposedScopeWire(target, scopeId, undefined)]
    : app.scopes.map((scope) => (scope.id === existing.id ? exposedScopeWire(target, scopeId, existing) : scope.wire));
  return {
    kind: "configure-audience",
    application: app.objectId,
    identifierUris: app.identifierUris.includes(uri) || !delegating ? app.identifierUris : [...app.identifierUris, uri],
    accessTokenVersion: delegating ? 2 : app.accessTokenVersion,
    scopes,
    fixes: [first, ...rest],
  };
};

/** The pre-authorizations that hold exactly the target's clients for `scopeId`, every other scope's left as they were. */
const preAuthorizeChangeOf = (target: OnboardingTarget, app: ObservedApplication, scopeId: string): OnboardingChange | undefined => {
  const clients: readonly string[] = target.delegation.kind === "delegate" ? target.delegation.clients : [];
  const holding = app.preAuthorized.filter((entry) => entry.permissionIds.includes(scopeId)).map((entry) => entry.appId);
  const added = minus(clients, holding);
  const removed = minus(holding, clients);
  if (added.length === 0 && removed.length === 0) return undefined;
  const kept = app.preAuthorized
    .map((entry) => ({
      appId: entry.appId,
      permissionIds: clients.includes(entry.appId)
        ? sortedUnique([...entry.permissionIds, scopeId])
        : entry.permissionIds.filter((id) => id !== scopeId),
    }))
    .filter((entry) => entry.permissionIds.length > 0);
  const fresh = added.filter((appId) => !app.preAuthorized.some((entry) => entry.appId === appId)).map((appId) => ({ appId, permissionIds: [scopeId] }));
  return { kind: "pre-authorize", application: app.objectId, preAuthorized: [...kept, ...fresh], added, removed };
};

/**
 * Each managed resource's desired delegated permission ids, or every resource
 * fault: a resource with permissions to consent and no service principal, or
 * one not publishing a permission. The one check of either.
 */
const desiredIdsOf = (
  consents: ReadonlyMap<CapabilityResource, readonly string[]>,
  observed: ObservedDirectory,
): Result<ReadonlyMap<CapabilityResource, readonly string[]>, NonEmptyArray<OnboardingFault>> => {
  const faults: OnboardingFault[] = [];
  const ids = new Map<CapabilityResource, readonly string[]>();
  for (const resource of MANAGED_RESOURCES) {
    const wanted = consents.get(resource) ?? [];
    const published = observed.resources.get(resource);
    if (wanted.length > 0 && published === undefined) faults.push({ kind: "resource-principal-missing", resource });
    const unpublished = nonEmpty(published === undefined ? [] : wanted.filter((permission) => !published.published.has(permission)));
    if (unpublished !== undefined) faults.push({ kind: "permission-unpublished", resource, permissions: unpublished });
    ids.set(resource, wanted.flatMap((permission) => {
      const id = published?.published.get(permission);
      return id === undefined ? [] : [id];
    }));
  }
  const refused = nonEmpty(faults);
  return refused === undefined ? ok(ids) : err(refused);
};

/** The application's required access with each managed resource's Scope entries exactly `ids`, its Role entries and every other resource kept. */
const requiredAccessChangeOf = (app: ObservedApplication, ids: ReadonlyMap<CapabilityResource, readonly string[]>): OnboardingChange | undefined => {
  const entriesOf = (resourceAppId: string) => app.requiredAccess.filter((entry) => entry.resourceAppId === resourceAppId).flatMap((entry) => entry.resourceAccess);
  const desiredOf = (resource: CapabilityResource): RequiredAccess["resourceAccess"] => [
    ...entriesOf(ENTRA_RESOURCE_APPS[resource]).filter((access) => access.type === "Role"),
    ...(ids.get(resource) ?? []).map((id) => ({ id, type: "Scope" as const })),
  ];
  const changed = nonEmpty(MANAGED_RESOURCES.filter((resource) => {
    const scopesNow = entriesOf(ENTRA_RESOURCE_APPS[resource]).filter((access) => access.type === "Scope").map((access) => access.id);
    return !sameSet(scopesNow, ids.get(resource) ?? []);
  }));
  if (changed === undefined) return undefined;
  const managed = MANAGED_RESOURCES.flatMap((resource): RequiredAccess[] => {
    const resourceAccess = desiredOf(resource);
    return resourceAccess.length === 0 ? [] : [{ resourceAppId: ENTRA_RESOURCE_APPS[resource], resourceAccess }];
  });
  const others = app.requiredAccess.filter((entry) => !isManagedResourceApp(entry.resourceAppId));
  return { kind: "declare-required-access", application: app.objectId, requiredAccess: [...others, ...managed], resources: changed };
};

/**
 * The consent change for one managed resource, if the audience principal's
 * consent differs from `wanted`. Called once planOnboarding found both
 * principals a grant needs, so a new consent always has them.
 */
const consentChangeOf = (
  resource: CapabilityResource,
  wanted: readonly string[],
  observed: ObservedDirectory,
  principal: string | undefined,
): OnboardingChange | undefined => {
  const held = observed.consents.get(resource);
  const scopes = nonEmpty(wanted);
  const resourcePrincipal = observed.resources.get(resource)?.principalId;
  if (held === undefined) {
    return scopes === undefined || principal === undefined || resourcePrincipal === undefined
      ? undefined
      : { kind: "grant-consent", resource, principal, resourcePrincipal, scopes };
  }
  if (sameSet(held.scopes, wanted)) return undefined;
  const removed = minus(held.scopes, wanted);
  return scopes === undefined
    ? { kind: "revoke-consent", resource, consent: held.id, removed }
    : { kind: "set-consent", resource, consent: held.id, scopes, added: minus(wanted, held.scopes), removed };
};

/** The inheritance change for one managed resource under agent-id, if the blueprint's inheritable permissions differ from `wanted`. */
const inheritChangeOf = (
  app: ObservedApplication,
  resource: CapabilityResource,
  wanted: readonly string[],
  observed: ObservedDirectory,
): OnboardingChange | undefined => {
  const held = observed.inheritable.get(ENTRA_RESOURCE_APPS[resource]);
  const scopes = nonEmpty(wanted);
  if (scopes === undefined) return held === undefined ? undefined : { kind: "withdraw-inheritable", application: app.objectId, resource };
  if (held?.kind === "enumerated" && sameSet(held.scopes, wanted)) return undefined;
  return { kind: "declare-inheritable", application: app.objectId, resource, scopes, exists: held !== undefined };
};

/** Every consent change, then under agent-id every inheritance change, over the managed resources. */
const grantChangesOf = (
  target: OnboardingTarget,
  app: ObservedApplication,
  consents: ReadonlyMap<CapabilityResource, readonly string[]>,
  observed: ObservedDirectory,
): readonly OnboardingChange[] => {
  const consentChanges = MANAGED_RESOURCES.map((resource) => consentChangeOf(resource, consents.get(resource) ?? [], observed, observed.principal));
  const inheritChanges = target.model === "agent-id"
    ? MANAGED_RESOURCES.map((resource) => inheritChangeOf(app, resource, consents.get(resource) ?? [], observed))
    : [];
  return [...consentChanges, ...inheritChanges].filter((change) => change !== undefined);
};

/**
 * The changes that make Entra agree with `target`, in the order they apply,
 * or every fault. `newScopeId` names the scope when the application exposes
 * none with the target's value yet (the shell draws it at random).
 *
 * Delegating, the scope is exposed before a client is pre-authorized for it;
 * offboarding, every client's pre-authorization is withdrawn before the scope
 * is disabled. Required access, then consent, then inheritance follow.
 */
export const planOnboarding = (
  target: OnboardingTarget,
  observed: ObservedDirectory,
  newScopeId: string,
): Result<OnboardingPlan, NonEmptyArray<OnboardingFault>> => {
  const app = observed.application;
  if (app === undefined) return err([{ kind: "audience-application-missing", audience: target.audience }]);
  const consents = consentsOf(target);
  const principalFault: OnboardingFault | undefined =
    observed.principal === undefined && target.delegation.kind === "delegate" ? { kind: "audience-principal-missing", audience: target.audience } : undefined;
  const ids = desiredIdsOf(consents, observed);
  if (!ids.ok) return err(principalFault === undefined ? ids.error : [principalFault, ...ids.error]);
  if (principalFault !== undefined) return err([principalFault]);
  const existing = app.scopes.find((scope) => scope.value === target.scope)?.id;
  const scopeId = existing ?? (target.delegation.kind === "delegate" ? newScopeId : undefined);
  const audience = audienceChangeOf(target, app, scopeId);
  const preAuthorize = scopeId === undefined ? undefined : preAuthorizeChangeOf(target, app, scopeId);
  const ordered = target.delegation.kind === "delegate" ? [audience, preAuthorize] : [preAuthorize, audience];
  const changes = [...ordered, requiredAccessChangeOf(app, ids.value), ...grantChangesOf(target, app, consents, observed)];
  return ok(changes.filter((change) => change !== undefined));
};

// ── Descriptions (for the operator; never a token, only ids and names) ───────

const list = (xs: readonly string[]): string => xs.join(", ");

/** One change, as the operator reads it in a plan. */
export const describeChange = (change: OnboardingChange): string =>
  match(change)
    .with({ kind: "configure-audience" }, (c) => `audience application: ${list(c.fixes.map(describeFix))}`)
    .with({ kind: "pre-authorize" }, (c) =>
      [c.added.length > 0 ? `pre-authorize ${list(c.added)}` : "", c.removed.length > 0 ? `stop pre-authorizing ${list(c.removed)}` : ""]
        .filter((part) => part !== "")
        .join("; "))
    .with({ kind: "declare-required-access" }, (c) => `required access: declare exactly the delegated permissions on ${list(c.resources)}`)
    .with({ kind: "grant-consent" }, (c) => `consent on ${c.resource}: grant ${list(c.scopes)} (all users)`)
    .with({ kind: "set-consent" }, (c) =>
      `consent on ${c.resource}: ${[c.added.length > 0 ? `add ${list(c.added)}` : "", c.removed.length > 0 ? `remove ${list(c.removed)}` : ""].filter((p) => p !== "").join("; ")}`)
    .with({ kind: "revoke-consent" }, (c) => `consent on ${c.resource}: revoke (${list(c.removed)})`)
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
    .with("scope-disabled", () => "disable the scope")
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
    .with({ kind: "delegates-nothing" }, (r) =>
      `the configuration delegates no capability for '${r.agent}': mark its capabilities delegated with CAPABILITY_AUTHORITY first` +
      (r.suggestions.length === 0
        ? ""
        : `, for example ${JSON.stringify(Object.fromEntries(r.suggestions.map((s) => [s.capability, { authority: "delegated", permissions: s.permissions }])))}`))
    .with({ kind: "still-delegates" }, (r) => `the configuration still delegates ${list(r.capabilities)} for '${r.agent}': mark them app before offboarding`)
    .with({ kind: "no-agent-selected" }, (r) =>
      r.intent === "delegate" ? "the configuration delegates no capability for any agent" : "every agent the configuration names still delegates")
    .exhaustive();
