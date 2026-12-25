/**
 * Agent onboarding fixtures (ADR-0109): a host's onboarding configuration,
 * spelled as the env the command reads and parsed by the production parser,
 * and an in-memory Entra that holds applications, principals, consents and
 * inheritable permissions and applies each OnboardingChange as Graph does.
 *
 * The in-memory Entra is the EntraOnboardingDirectory fake. It holds scopes as
 * Graph does, every property kept, and writes a configure-audience change as
 * the Graph adapter does (the managed scope set over the one with its id, every
 * other property and scope kept), and a pre-authorize or required-access
 * change merged into what it holds with the adapter's own pure merges
 * (preAuthorizedWith, requiredAccessWith). It refuses what Entra refuses, so a
 * plan in the wrong order fails against it:
 *   - a pre-authorization naming a scope the application does not expose
 *     enabled (400);
 *   - disabling or removing a scope a client is still pre-authorized for (400);
 *   - a second tenant-wide consent for one principal and resource (409), and
 *     a change to a consent or inheritable rule that is not there (404).
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import {
  audienceUriOf,
  ENTRA_RESOURCE_APPS,
  MANAGED_RESOURCES,
  onboardingTargetsOf,
  preAuthorizedWith,
  requiredAccessWith,
  type ConsentId,
  type InheritedScopes,
  type ManagedScope,
  type ObservedDirectory,
  type ObservedResource,
  type OnboardingChange,
  type OnboardingIntent,
  type OnboardingSelection,
  type OnboardingTarget,
} from "../agent-onboarding.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../capability-catalog.js";
import { parseOnboardingConfig, type OnboardingConfig } from "../config.js";
import type { DirectoryFault, EntraOnboardingDirectory } from "../port/entra-onboarding-directory.js";
import type {
  CapabilityResource,
  EntraApplicationObjectId,
  EntraClientId,
  EntraPermissionId,
  EntraServicePrincipalId,
} from "../run-authority-contract.js";
import type { NonEmptyArray } from "../primitives.js";
import { unwrap } from "./fixtures.js";

// ── The configuration ────────────────────────────────────────────────────────

export const TENANT = "3e98947b-7c20-4447-a594-3078a0b728c1";
export const CLIENT_APP = "7cfc0b5f-bdf5-42d9-905a-9581bf618c48";
export const OTHER_CLIENT_APP = "0b5f7cfc-42d9-bdf5-905a-618c489581bf";
export const SCOPE = "access_agent";

/** One agent client as the host configures it. */
export type AgentSpec = {
  readonly identity: string;
  /** Its own blueprint (agent-id); unused under app-registration. */
  readonly blueprint: string;
  /** The capabilities it is assigned (AGENT_CLIENT_SCOPES). */
  readonly assigned: readonly string[];
};

export const AGENTS = {
  "fugue-agent-mail": {
    identity: "60187387-6931-4e23-b487-2852bdfc673e",
    blueprint: "95cc0395-0594-4e96-9f09-02a61b847c08",
    assigned: ["msgraph:mail.send"],
  },
  "fugue-agent-sites": {
    identity: "2719bc35-e540-40cf-bf69-566ede1fbecf",
    blueprint: "e8755d58-c88b-4ecf-a759-50ee22ea3839",
    assigned: ["msgraph:sites.read"],
  },
  "fugue-agent-dynamics": {
    identity: "da4da836-e110-4a44-a6fb-42ea8967f48a",
    blueprint: "a8627bfb-71c7-43ab-9c52-aa4aa6518261",
    assigned: ["dynamics:read", "msgraph:sites.read"],
  },
} as const satisfies Record<string, AgentSpec>;

export type OnboardingEnvSpec = {
  readonly model?: "agent-id" | "app-registration";
  readonly agents?: Readonly<Record<string, AgentSpec>>;
  /** CAPABILITY_AUTHORITY: each capability marked delegated, with its permissions. */
  readonly delegated?: Readonly<Record<string, readonly string[]>>;
  readonly clients?: readonly string[];
  readonly scope?: string;
};

/** The env a host with `spec` runs with: the keys onboarding reads, and nothing else. */
export const onboardingEnv = (spec: OnboardingEnvSpec = {}): Record<string, string> => {
  const agents: Readonly<Record<string, AgentSpec>> = spec.agents ?? AGENTS;
  const model = spec.model ?? "agent-id";
  const ids = Object.keys(agents);
  const delegated = spec.delegated ?? {};
  return {
    AGENT_CLIENT_MAP: JSON.stringify(Object.fromEntries(ids.map((id) => [`dag-${id}`, id]))),
    AGENT_CLIENT_SCOPES: JSON.stringify(Object.fromEntries(ids.map((id) => [id, agents[id]?.assigned ?? []]))),
    ENTRA_TENANT_ID: TENANT,
    ENTRA_IDENTITY_MODEL: model,
    ENTRA_AGENT_IDENTITIES: JSON.stringify(Object.fromEntries(ids.map((id) => [id, agents[id]?.identity]))),
    ...(model === "agent-id" ? { ENTRA_AGENT_BLUEPRINTS: JSON.stringify(Object.fromEntries(ids.map((id) => [id, agents[id]?.blueprint]))) } : {}),
    ...(Object.keys(delegated).length === 0
      ? {}
      : {
          CAPABILITY_AUTHORITY: JSON.stringify(
            Object.fromEntries(Object.entries(delegated).map(([capability, permissions]) => [capability, { authority: "delegated", permissions }])),
          ),
        }),
    DELEGATED_SCOPE: spec.scope ?? SCOPE,
    DELEGATED_CLIENT_APPS: (spec.clients ?? [CLIENT_APP]).join(","),
  };
};

export const onboardingConfigOf = (env: Record<string, string | undefined>): OnboardingConfig => unwrap(parseOnboardingConfig(env));

/** The targets onboardingTargetsOf reads from `env`, through the code catalog with its CAPABILITY_AUTHORITY. */
export const targetsOf = (
  env: Record<string, string | undefined>,
  selection: OnboardingSelection = { kind: "all" },
  intent: OnboardingIntent = "delegate",
): ReturnType<typeof onboardingTargetsOf> => {
  const config = onboardingConfigOf(env);
  const catalog = unwrap(loadCapabilityCatalog(CAPABILITY_CATALOG, config.CAPABILITY_AUTHORITY));
  return onboardingTargetsOf(config, catalog, selection, intent);
};

/** The one target `env` names for `agent`. */
export const targetOf = (env: Record<string, string | undefined>, agent: string, intent: OnboardingIntent = "delegate"): OnboardingTarget =>
  unwrap(targetsOf(env, { kind: "agents", agents: [agent] }, intent))[0];

// ── The resources ────────────────────────────────────────────────────────────

// The fake's ids, branded as the Graph adapter's parse brands Graph's: a test id need not be a GUID.
export const applicationObjectId = (id: string): EntraApplicationObjectId => id as EntraApplicationObjectId;
export const servicePrincipalId = (id: string): EntraServicePrincipalId => id as EntraServicePrincipalId;
export const permissionId = (id: string): EntraPermissionId => id as EntraPermissionId;
export const consentId = (id: string): ConsentId => id as ConsentId;
export const clientId = (id: string): EntraClientId => id as EntraClientId;

/** The delegated permissions each resource publishes in the in-memory tenant, value → id. */
export const PUBLISHED: { readonly [R in CapabilityResource]: ReadonlyMap<string, EntraPermissionId> } = {
  graph: new Map(([
    ["offline_access", "7427e0e9-2fba-42fe-b0c0-848c9e6a8182"],
    ["Mail.Send", "e383f46e-2787-4529-855e-0e479a3ffac0"],
    ["Mail.Send.Shared", "a367ab51-6b49-43bf-a716-a1fb06d2a174"],
    ["Mail.ReadWrite", "024d486e-b451-40bb-833d-3e66d98c5c73"],
    ["Sites.Read.All", "205e70e5-aba6-4c52-a976-6d2d46c48043"],
    ["Sites.Selected", "f3d5b8a6-7c4b-4b4f-8b77-2c5f7d1b0a1e"],
    ["User.Read", "e1fe6dd8-ba31-4d61-89e7-88639da4683d"],
  ] as const).map(([value, id]) => [value, permissionId(id)] as const)),
  dynamics: new Map([["user_impersonation", permissionId("78ce3f0f-a1ce-49c2-8cde-64b5c0896db4")]]),
};

const RESOURCE_PRINCIPALS: { readonly [R in CapabilityResource]: string } = {
  graph: "5b6e9d7a-0000-4000-8000-00000000a001",
  dynamics: "5b6e9d7a-0000-4000-8000-00000000a007",
};

// ── The in-memory Entra ──────────────────────────────────────────────────────

/** A scope as Graph holds it: `id`, `value`, `type`, `isEnabled`, and any other property. */
export type HeldScope = { readonly id: string; readonly value: string; readonly type: string; readonly isEnabled: boolean } & Readonly<Record<string, unknown>>;

/** A client pre-authorized for some scope ids. */
export type HeldPreAuthorization = { appId: string; permissionIds: string[] };

/** One resource's required access. */
export type HeldRequiredAccess = { resourceAppId: string; resourceAccess: { id: string; type: "Scope" | "Role" }[] };

/** An application as the in-memory Entra holds it. */
export type HeldApplication = {
  objectId: string;
  identifierUris: string[];
  accessTokenVersion: number | null;
  scopes: HeldScope[];
  preAuthorized: HeldPreAuthorization[];
  requiredAccess: HeldRequiredAccess[];
};

/** A delegated permission grant: the client principal, the resource principal, its permissions, tenant-wide unless for one user. */
export type HeldConsent = { clientId: string; resourceId: string; scopes: string[]; consentType?: "AllPrincipals" | "Principal" };

export type EntraSeed = {
  /** By client id (appId). */
  readonly applications?: Readonly<Record<string, Omit<HeldApplication, "objectId"> & { readonly objectId?: string }>>;
  /** Service principal object id by client id. */
  readonly principals?: Readonly<Record<string, string>>;
  /** Tenant-wide consents by grant id. */
  readonly consents?: Readonly<Record<string, HeldConsent>>;
  /** Inheritable rules by application object id, then resource application id. */
  readonly inheritable?: Readonly<Record<string, Readonly<Record<string, InheritedScopes>>>>;
  /** Resources with no service principal in the tenant. */
  readonly unprovisioned?: readonly CapabilityResource[];
};

export type InMemoryEntra = EntraOnboardingDirectory & {
  readonly applications: Map<string, HeldApplication>;
  readonly principals: Map<string, string>;
  readonly consents: Map<string, HeldConsent>;
  /** By application object id, then resource application id. */
  readonly inheritable: Map<string, Map<string, InheritedScopes>>;
  /** Every change applied, in order, written or refused. */
  readonly writes: OnboardingChange[];
};

const refused = (operation: string, status: number, message: string): Result<never, DirectoryFault> =>
  err({ kind: "refused", operation, request: "write", status, code: status === 409 ? "Conflict" : "Request_BadRequest", message });

/** The application by object id, or a 404. */
const heldApp = (entra: InMemoryEntra, objectId: string): Result<HeldApplication, DirectoryFault> => {
  const app = [...entra.applications.values()].find((a) => a.objectId === objectId);
  return app === undefined ? refused("application", 404, "no such application") : ok(app);
};

/** The managed scope, admin consent only and enabled, written over the held one's own properties, as the Graph adapter writes it. */
const writtenScope = (scope: ManagedScope, held: HeldScope | undefined): HeldScope => ({
  adminConsentDisplayName: "consent text",
  ...held,
  id: scope.id,
  value: scope.value,
  type: "Admin",
  isEnabled: true,
});

/** Refused when a client stays pre-authorized for a scope `scopes` does not expose enabled. */
const exposesPreAuthorized = (preAuthorized: readonly HeldPreAuthorization[], scopes: readonly HeldScope[], operation: string): Result<void, DirectoryFault> => {
  const enabled = new Set(scopes.filter((s) => s.isEnabled).map((s) => s.id));
  return preAuthorized.some((p) => p.permissionIds.some((id) => !enabled.has(id)))
    ? refused(operation, 400, "a pre-authorized scope must be exposed and enabled")
    : ok(undefined);
};

const configureAudience = (
  entra: InMemoryEntra,
  target: OnboardingTarget,
  c: Extract<OnboardingChange, { kind: "configure-audience" }>,
): Result<void, DirectoryFault> => {
  const app = heldApp(entra, c.application);
  if (!app.ok) return app;
  const scopes = app.value.scopes.some((s) => s.id === c.scope.id)
    ? app.value.scopes.map((s) => (s.id === c.scope.id ? writtenScope(c.scope, s) : s))
    : [...app.value.scopes, writtenScope(c.scope, undefined)];
  const exposed = exposesPreAuthorized(app.value.preAuthorized, scopes, "configure-audience");
  if (!exposed.ok) return exposed;
  const uri = audienceUriOf(target.audience);
  if (c.fixes.includes("identifier-uri") && !app.value.identifierUris.some((u) => u.toLowerCase() === uri)) app.value.identifierUris.push(uri);
  if (c.fixes.includes("token-version")) app.value.accessTokenVersion = 2;
  app.value.scopes = scopes;
  return ok(undefined);
};

const disableScope = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "disable-scope" }>): Result<void, DirectoryFault> => {
  const app = heldApp(entra, c.application);
  if (!app.ok) return app;
  const scopes = app.value.scopes.map((s) => (s.id === c.scope.id ? { ...s, isEnabled: false } : s));
  const exposed = exposesPreAuthorized(app.value.preAuthorized, scopes, "disable-scope");
  if (!exposed.ok) return exposed;
  app.value.scopes = scopes;
  return ok(undefined);
};

const preAuthorize = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "pre-authorize" }>): Result<void, DirectoryFault> => {
  const app = heldApp(entra, c.application);
  if (!app.ok) return app;
  const held = app.value.preAuthorized.map((p) => ({ appId: clientId(p.appId), permissionIds: p.permissionIds.map(permissionId) }));
  const merged = preAuthorizedWith(held, c.scopeId, c.clients).map((p) => ({ appId: p.appId, permissionIds: [...p.permissionIds] }));
  const exposed = exposesPreAuthorized(merged, app.value.scopes, "pre-authorize");
  if (!exposed.ok) return exposed;
  app.value.preAuthorized = merged;
  return ok(undefined);
};

const declareRequiredAccess = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "declare-required-access" }>): Result<void, DirectoryFault> => {
  const app = heldApp(entra, c.application);
  if (!app.ok) return app;
  const held = app.value.requiredAccess.map((r) => ({
    resourceAppId: clientId(r.resourceAppId),
    resourceAccess: r.resourceAccess.map((a) => ({ id: permissionId(a.id), type: a.type })),
  }));
  app.value.requiredAccess = requiredAccessWith(held, c.delegated).map((r) => ({ resourceAppId: r.resourceAppId, resourceAccess: [...r.resourceAccess] }));
  return ok(undefined);
};

const grantConsent = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "grant-consent" }>): Result<void, DirectoryFault> => {
  if ([...entra.consents.values()].some((g) => g.clientId === c.principal && g.resourceId === c.resourcePrincipal && g.consentType !== "Principal")) {
    return refused("grant-consent", 409, "Permission entry already exists");
  }
  entra.consents.set(`grant-${entra.consents.size + 1}-${c.resource}`, { clientId: c.principal, resourceId: c.resourcePrincipal, scopes: [...c.scopes] });
  return ok(undefined);
};

const setConsent = (entra: InMemoryEntra, id: string, scopes: readonly string[] | undefined): Result<void, DirectoryFault> => {
  const held = entra.consents.get(id);
  if (held === undefined) return refused("consent", 404, "no such grant");
  if (scopes === undefined) entra.consents.delete(id);
  else held.scopes = [...scopes];
  return ok(undefined);
};

const inheritableOn = (entra: InMemoryEntra, application: string): Map<string, InheritedScopes> => {
  const held = entra.inheritable.get(application) ?? new Map<string, InheritedScopes>();
  entra.inheritable.set(application, held);
  return held;
};

const declareInheritable = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "declare-inheritable" }>): Result<void, DirectoryFault> => {
  const held = inheritableOn(entra, c.application);
  const resourceApp = ENTRA_RESOURCE_APPS[c.resource];
  if (c.exists !== held.has(resourceApp)) return refused("declare-inheritable", c.exists ? 404 : 409, "inheritable rule mismatch");
  held.set(resourceApp, { kind: "enumerated", scopes: [...c.scopes] });
  return ok(undefined);
};

const withdrawInheritable = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "withdraw-inheritable" }>): Result<void, DirectoryFault> => {
  const held = inheritableOn(entra, c.application);
  return held.delete(ENTRA_RESOURCE_APPS[c.resource]) ? ok(undefined) : refused("withdraw-inheritable", 404, "no such rule");
};

/** Apply one change to the in-memory Entra as Graph would. */
const applyChange = (entra: InMemoryEntra, target: OnboardingTarget, change: OnboardingChange): Result<void, DirectoryFault> =>
  match(change)
    .with({ kind: "configure-audience" }, (c) => configureAudience(entra, target, c))
    .with({ kind: "disable-scope" }, (c) => disableScope(entra, c))
    .with({ kind: "pre-authorize" }, (c) => preAuthorize(entra, c))
    .with({ kind: "declare-required-access" }, (c) => declareRequiredAccess(entra, c))
    .with({ kind: "grant-consent" }, (c) => grantConsent(entra, c))
    .with({ kind: "set-consent" }, (c) => setConsent(entra, c.consent, c.scopes))
    .with({ kind: "revoke-consent" }, (c) => setConsent(entra, c.consent, undefined))
    .with({ kind: "declare-inheritable" }, (c) => declareInheritable(entra, c))
    .with({ kind: "withdraw-inheritable" }, (c) => withdrawInheritable(entra, c))
    .exhaustive();

const resourcesOf = (unprovisioned: readonly CapabilityResource[]): ReadonlyMap<CapabilityResource, ObservedResource> =>
  new Map(
    MANAGED_RESOURCES.filter((r) => !unprovisioned.includes(r)).map(
      (r) => [r, { principalId: servicePrincipalId(RESOURCE_PRINCIPALS[r]), published: PUBLISHED[r] }] as const,
    ),
  );

/** What the in-memory Entra holds for `target`, as the Graph adapter would read it. */
const observe = (entra: InMemoryEntra, resources: ReadonlyMap<CapabilityResource, ObservedResource>, target: OnboardingTarget): ObservedDirectory => {
  const app = entra.applications.get(target.audience);
  const principal = entra.principals.get(target.audience);
  const held = principal === undefined ? [] : [...entra.consents.entries()].filter(([, g]) => g.clientId === principal);
  const resourceOf = (resourceId: string) => MANAGED_RESOURCES.find((r) => resources.get(r)?.principalId === resourceId);
  const consents = new Map(
    MANAGED_RESOURCES.flatMap((resource) => {
      const grant = held.find(([, g]) => g.consentType !== "Principal" && resourceOf(g.resourceId) === resource);
      return grant === undefined ? [] : [[resource, { id: consentId(grant[0]), scopes: [...grant[1].scopes] }] as const];
    }),
  );
  const userConsents = held.flatMap(([id, g]) => {
    const resource = resourceOf(g.resourceId);
    return g.consentType === "Principal" && resource !== undefined ? [{ id: consentId(id), scopes: [...g.scopes], resource }] : [];
  });
  const rules = app === undefined ? new Map<string, InheritedScopes>() : (entra.inheritable.get(app.objectId) ?? new Map<string, InheritedScopes>());
  return {
    application:
      app === undefined
        ? undefined
        : {
            objectId: applicationObjectId(app.objectId),
            identifierUris: [...app.identifierUris],
            accessTokenVersion: app.accessTokenVersion,
            scopes: app.scopes.map((s) => ({ id: permissionId(s.id), value: s.value, adminOnly: s.type === "Admin", enabled: s.isEnabled })),
            preAuthorized: app.preAuthorized.map((p) => ({ appId: clientId(p.appId), permissionIds: p.permissionIds.map(permissionId) })),
            requiredAccess: app.requiredAccess.map((r) => ({
              resourceAppId: clientId(r.resourceAppId),
              resourceAccess: r.resourceAccess.map((a) => ({ id: permissionId(a.id), type: a.type })),
            })),
          },
    principal: principal === undefined ? undefined : servicePrincipalId(principal),
    resources,
    consents,
    userConsents,
    inheritable:
      target.model === "agent-id"
        ? new Map(MANAGED_RESOURCES.flatMap((resource) => {
            const rule = rules.get(ENTRA_RESOURCE_APPS[resource]);
            return rule === undefined ? [] : [[resource, rule] as const];
          }))
        : new Map(),
  };
};

/** The resource principal's object id the in-memory Entra uses for `resource`. */
export const resourcePrincipalOf = (resource: CapabilityResource): string => RESOURCE_PRINCIPALS[resource];

/** An in-memory Entra holding `seed`. */
export const inMemoryEntra = (seed: EntraSeed = {}): InMemoryEntra => {
  const resources = resourcesOf(seed.unprovisioned ?? []);
  const entra: InMemoryEntra = {
    applications: new Map(
      Object.entries(seed.applications ?? {}).map(([appId, app]) => [
        appId,
        {
          objectId: app.objectId ?? `obj-${appId}`,
          identifierUris: [...app.identifierUris],
          accessTokenVersion: app.accessTokenVersion,
          scopes: app.scopes.map((s) => ({ ...s })),
          preAuthorized: app.preAuthorized.map((p) => ({ appId: p.appId, permissionIds: [...p.permissionIds] })),
          requiredAccess: app.requiredAccess.map((r) => ({ resourceAppId: r.resourceAppId, resourceAccess: [...r.resourceAccess] })),
        },
      ]),
    ),
    principals: new Map(Object.entries(seed.principals ?? {})),
    consents: new Map(Object.entries(seed.consents ?? {}).map(([id, g]) => [id, { ...g, scopes: [...g.scopes] }])),
    inheritable: new Map(Object.entries(seed.inheritable ?? {}).map(([obj, rules]) => [obj, new Map(Object.entries(rules))])),
    writes: [],
    observe: async (target) => ok(observe(entra, resources, target)),
    apply: async (target, change) => {
      entra.writes.push(change);
      return applyChange(entra, target, change);
    },
  };
  return entra;
};

/** A blank application for `appId`: no identifier URI, v1 tokens, nothing exposed, pre-authorized or required. */
export const blankApplication = (): Omit<HeldApplication, "objectId"> => ({
  identifierUris: [],
  accessTokenVersion: null,
  scopes: [],
  preAuthorized: [],
  requiredAccess: [],
});

/** An in-memory Entra where every agent's audience exists, blank, with a service principal. */
export const freshTenant = (target: OnboardingTarget | NonEmptyArray<OnboardingTarget>): InMemoryEntra => {
  const targets = Array.isArray(target) ? target : [target];
  return inMemoryEntra({
    applications: Object.fromEntries(targets.map((t) => [t.audience, blankApplication()])),
    principals: Object.fromEntries(targets.map((t) => [t.audience, `sp-${t.audience}`])),
  });
};
