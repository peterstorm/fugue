/**
 * Agent onboarding fixtures (ADR-0109): a host's onboarding configuration,
 * spelled as the env the command reads and parsed by the production parser,
 * and an in-memory Entra that holds applications, principals, consents and
 * inheritable permissions and applies each OnboardingChange as Graph does.
 *
 * The in-memory Entra is the EntraOnboardingDirectory fake. It refuses what
 * Entra refuses, so a plan in the wrong order fails against it:
 *   - a pre-authorization naming a scope the application does not expose
 *     enabled (400);
 *   - disabling or removing a scope a client is still pre-authorized for (400);
 *   - a second tenant-wide consent for one principal and resource (409), and
 *     a change to a consent or inheritable rule that is not there (404).
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import {
  ENTRA_RESOURCE_APPS,
  MANAGED_RESOURCES,
  onboardingTargetsOf,
  type InheritedScopes,
  type ObservedDirectory,
  type ObservedResource,
  type OnboardingChange,
  type OnboardingIntent,
  type OnboardingSelection,
  type OnboardingTarget,
  type PreAuthorization,
  type RequiredAccess,
  type WireObject,
} from "../agent-onboarding.js";
import { CAPABILITY_CATALOG, loadCapabilityCatalog } from "../capability-catalog.js";
import { parseOnboardingConfig, type OnboardingConfig } from "../config.js";
import type { DirectoryFault, EntraOnboardingDirectory } from "../port/entra-onboarding-directory.js";
import type { CapabilityResource, NonEmptyArray } from "../run-authority-contract.js";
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

/** The delegated permissions each resource publishes in the in-memory tenant, value → id. */
export const PUBLISHED: { readonly [R in CapabilityResource]: ReadonlyMap<string, string> } = {
  graph: new Map([
    ["offline_access", "7427e0e9-2fba-42fe-b0c0-848c9e6a8182"],
    ["Mail.Send", "e383f46e-2787-4529-855e-0e479a3ffac0"],
    ["Mail.Send.Shared", "a367ab51-6b49-43bf-a716-a1fb06d2a174"],
    ["Mail.ReadWrite", "024d486e-b451-40bb-833d-3e66d98c5c73"],
    ["Sites.Read.All", "205e70e5-aba6-4c52-a976-6d2d46c48043"],
    ["Sites.Selected", "f3d5b8a6-7c4b-4b4f-8b77-2c5f7d1b0a1e"],
    ["User.Read", "e1fe6dd8-ba31-4d61-89e7-88639da4683d"],
  ]),
  dynamics: new Map([["user_impersonation", "78ce3f0f-a1ce-49c2-8cde-64b5c0896db4"]]),
};

const RESOURCE_PRINCIPALS: { readonly [R in CapabilityResource]: string } = {
  graph: "5b6e9d7a-0000-4000-8000-00000000a001",
  dynamics: "5b6e9d7a-0000-4000-8000-00000000a007",
};

// ── The in-memory Entra ──────────────────────────────────────────────────────

/** An application as the in-memory Entra holds it: its scopes in wire form, as Graph returns them. */
export type HeldApplication = {
  objectId: string;
  identifierUris: string[];
  accessTokenVersion: number | null;
  scopes: WireObject[];
  preAuthorized: PreAuthorization[];
  requiredAccess: RequiredAccess[];
};

/** A tenant-wide consent: the client principal, the resource principal, its permissions. */
export type HeldConsent = { clientId: string; resourceId: string; scopes: string[] };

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
  readonly inheritable: Map<string, Map<string, InheritedScopes>>;
  /** Every change applied, in order, written or refused. */
  readonly writes: OnboardingChange[];
};

const refused = (operation: string, status: number, message: string): Result<never, DirectoryFault> =>
  err({ kind: "refused", operation, status, code: status === 409 ? "Conflict" : "Request_BadRequest", message });

const scopeIdOf = (wire: WireObject): string => String(wire["id"]);
const isEnabledWire = (wire: WireObject): boolean => wire["isEnabled"] === true;

/** The application by object id, or a 404. */
const heldApp = (entra: InMemoryEntra, objectId: string): Result<HeldApplication, DirectoryFault> => {
  const app = [...entra.applications.values()].find((a) => a.objectId === objectId);
  return app === undefined ? refused("application", 404, "no such application") : ok(app);
};

const configureAudience = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "configure-audience" }>): Result<void, DirectoryFault> => {
  const app = heldApp(entra, c.application);
  if (!app.ok) return app;
  const referenced = new Set(app.value.preAuthorized.flatMap((p) => p.permissionIds));
  const stillReferenced = [...referenced].filter((id) => {
    const after = c.scopes.find((s) => scopeIdOf(s) === id);
    return after === undefined || !isEnabledWire(after);
  });
  if (stillReferenced.length > 0) return refused("configure-audience", 400, "a pre-authorized scope cannot be disabled or removed");
  Object.assign(app.value, { identifierUris: [...c.identifierUris], accessTokenVersion: c.accessTokenVersion, scopes: c.scopes.map((s) => ({ ...s })) });
  return ok(undefined);
};

const preAuthorize = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "pre-authorize" }>): Result<void, DirectoryFault> => {
  const app = heldApp(entra, c.application);
  if (!app.ok) return app;
  const enabled = new Set(app.value.scopes.filter(isEnabledWire).map(scopeIdOf));
  if (c.preAuthorized.some((p) => p.permissionIds.some((id) => !enabled.has(id)))) {
    return refused("pre-authorize", 400, "a pre-authorization names a scope the application does not expose");
  }
  app.value.preAuthorized = c.preAuthorized.map((p) => ({ appId: p.appId, permissionIds: [...p.permissionIds] }));
  return ok(undefined);
};

const grantConsent = (entra: InMemoryEntra, c: Extract<OnboardingChange, { kind: "grant-consent" }>): Result<void, DirectoryFault> => {
  if ([...entra.consents.values()].some((g) => g.clientId === c.principal && g.resourceId === c.resourcePrincipal)) {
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
const applyChange = (entra: InMemoryEntra, change: OnboardingChange): Result<void, DirectoryFault> =>
  match(change)
    .with({ kind: "configure-audience" }, (c) => configureAudience(entra, c))
    .with({ kind: "pre-authorize" }, (c) => preAuthorize(entra, c))
    .with({ kind: "declare-required-access" }, (c) => {
      const app = heldApp(entra, c.application);
      if (app.ok) app.value.requiredAccess = c.requiredAccess.map((r) => ({ resourceAppId: r.resourceAppId, resourceAccess: [...r.resourceAccess] }));
      return app.ok ? ok(undefined) : app;
    })
    .with({ kind: "grant-consent" }, (c) => grantConsent(entra, c))
    .with({ kind: "set-consent" }, (c) => setConsent(entra, c.consent, c.scopes))
    .with({ kind: "revoke-consent" }, (c) => setConsent(entra, c.consent, undefined))
    .with({ kind: "declare-inheritable" }, (c) => declareInheritable(entra, c))
    .with({ kind: "withdraw-inheritable" }, (c) => withdrawInheritable(entra, c))
    .exhaustive();

const resourcesOf = (unprovisioned: readonly CapabilityResource[]): ReadonlyMap<CapabilityResource, ObservedResource> =>
  new Map(
    MANAGED_RESOURCES.filter((r) => !unprovisioned.includes(r)).map((r) => [r, { principalId: RESOURCE_PRINCIPALS[r], published: PUBLISHED[r] }] as const),
  );

/** What the in-memory Entra holds for `target`, as the Graph adapter would read it. */
const observe = (entra: InMemoryEntra, resources: ReadonlyMap<CapabilityResource, ObservedResource>, target: OnboardingTarget): ObservedDirectory => {
  const app = entra.applications.get(target.audience);
  const principal = entra.principals.get(target.audience);
  const consents = new Map(
    MANAGED_RESOURCES.flatMap((resource) => {
      const resourceId = resources.get(resource)?.principalId;
      const held = [...entra.consents.entries()].find(([, g]) => g.clientId === principal && g.resourceId === resourceId);
      return principal === undefined || held === undefined ? [] : [[resource, { id: held[0], scopes: [...held[1].scopes] }] as const];
    }),
  );
  return {
    application:
      app === undefined
        ? undefined
        : {
            objectId: app.objectId,
            identifierUris: [...app.identifierUris],
            accessTokenVersion: app.accessTokenVersion,
            scopes: app.scopes.map((wire) => ({
              id: scopeIdOf(wire),
              value: String(wire["value"]),
              adminOnly: wire["type"] === "Admin",
              enabled: isEnabledWire(wire),
              wire: { ...wire },
            })),
            preAuthorized: app.preAuthorized.map((p) => ({ appId: p.appId, permissionIds: [...p.permissionIds] })),
            requiredAccess: app.requiredAccess.map((r) => ({ resourceAppId: r.resourceAppId, resourceAccess: [...r.resourceAccess] })),
          },
    principal,
    resources,
    consents,
    inheritable: target.model === "agent-id" && app !== undefined ? new Map(entra.inheritable.get(app.objectId) ?? []) : new Map(),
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
    apply: async (_target, change) => {
      entra.writes.push(change);
      return applyChange(entra, change);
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
