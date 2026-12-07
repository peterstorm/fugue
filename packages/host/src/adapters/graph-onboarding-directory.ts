/**
 * Microsoft Graph as the agent onboarding directory (ADR-0109): reads what
 * Entra holds for a target, and writes one OnboardingChange at a time.
 *
 * Applications (a blueprint is one) and a blueprint's inheritable permissions
 * go through Graph beta, the version that serves Agent ID objects; service
 * principals and delegated permission grants through v1.0. A beta
 * pre-authorization names its scopes `permissionIds` (v1.0:
 * `delegatedPermissionIds`); both are read, and beta's is written.
 *
 * Every answer is parsed, never cast: ids into their brands (a GUID, or a
 * grant's base64url id), so every id this module puts in a URL is one Graph
 * issued in that form. A 2xx body this module cannot read is `unreadable`
 * (a collection the read selects and Graph leaves out among them: read as
 * empty, writing it back would drop what it holds), an error status
 * `refused` (with Graph's error code and message), and a transport fault, a
 * timeout or a body cut short `unreachable`. Paged reads follow
 * `@odata.nextLink` only within the Graph origin, and no redirect is followed
 * (one is a transport fault), so the token is never sent elsewhere. The
 * bearer token is sent in the Authorization header only; no fault or line
 * carries it.
 *
 * Graph replaces a collection whole, so a change to the scopes, the
 * pre-authorizations or the required access reads the application first and
 * writes the collection back merged: the managed part set (the scope over the
 * one with its id, keeping its other properties; preAuthorizedWith;
 * requiredAccessWith), everything else exactly as read just before the write.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import {
  ENTRA_RESOURCE_APPS,
  holdsIdentifierUri,
  MANAGED_RESOURCES,
  parseConsentId,
  preAuthorizedWith,
  requiredAccessWith,
  type ExposedScope,
  type ManagedScope,
  type InheritedScopes,
  type ObservedApplication,
  type ObservedConsent,
  type ObservedDirectory,
  type ObservedResource,
  type OnboardingChange,
  type OnboardingTarget,
} from "../domain/agent-onboarding.js";
import {
  parseEntraApplicationObjectId,
  parseEntraClientId,
  parseEntraPermissionId,
  parseEntraServicePrincipalId,
} from "../domain/entra-guid.js";
import type { GraphAdminToken } from "../domain/onboard-agent-command.js";
import type { DirectoryFault, DirectoryRequest, EntraOnboardingDirectory } from "../domain/port/entra-onboarding-directory.js";
import type { CapabilityResource, EntraApplicationObjectId, EntraServicePrincipalId } from "../domain/run-authority-contract.js";

/** The minimal `fetch` surface this adapter uses, injected for network-free tests. */
export type AdminFetch = (
  url: string,
  init: {
    readonly method: "GET" | "POST" | "PATCH" | "DELETE";
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
    /** Always "error": a redirect must not carry the bearer token anywhere. */
    readonly redirect: "error";
  },
) => Promise<{ readonly status: number; readonly text: () => Promise<string> }>;

export type GraphOnboardingDeps = {
  /** An Entra administrator's Graph access token, checked for the host's tenant. */
  readonly token: GraphAdminToken;
  readonly fetch?: AdminFetch;
  /** Each call's deadline, the body included. */
  readonly timeoutMs?: number;
  /** The Graph origin; a test may point it elsewhere. */
  readonly graphOrigin?: string;
};

const DEFAULT_TIMEOUT_MS = 30_000;

// ── Wire shapes ──────────────────────────────────────────────────────────────

/** A string parsed into a brand by its one parser; a refusal is a parse issue. */
const branded = <B>(parse: (raw: unknown) => Result<B, string>) =>
  z.string().transform((raw, ctx): B => {
    const parsed = parse(raw);
    if (parsed.ok) return parsed.value;
    ctx.addIssue({ code: "custom", message: parsed.error });
    return z.NEVER;
  });

const ClientIdWire = branded(parseEntraClientId);
const PermissionIdWire = branded(parseEntraPermissionId);

/** A scope as Graph holds it: the managed properties parsed, every other kept to be written back. */
const ScopeWire = z.looseObject({ id: PermissionIdWire, value: z.string(), type: z.string().nullish(), isEnabled: z.boolean().nullish() });
const PreAuthorizationWire = z.looseObject({
  appId: ClientIdWire,
  permissionIds: z.array(PermissionIdWire).nullish(),
  delegatedPermissionIds: z.array(PermissionIdWire).nullish(),
});
const RequiredAccessWire = z.object({
  resourceAppId: ClientIdWire,
  resourceAccess: z.array(z.object({ id: PermissionIdWire, type: z.enum(["Scope", "Role"]) })),
});
/** The collections are required: the read selects them, and Graph returns each, empty when it holds none. */
const ApplicationWire = z.object({
  id: branded(parseEntraApplicationObjectId),
  identifierUris: z.array(z.string()),
  api: z.object({
    requestedAccessTokenVersion: z.number().nullish(),
    oauth2PermissionScopes: z.array(ScopeWire),
    preAuthorizedApplications: z.array(PreAuthorizationWire),
  }),
  requiredResourceAccess: z.array(RequiredAccessWire),
});
const PrincipalWire = z.object({ id: branded(parseEntraServicePrincipalId) });
const ResourcePrincipalWire = z.object({
  id: branded(parseEntraServicePrincipalId),
  oauth2PermissionScopes: z.array(z.object({ id: PermissionIdWire, value: z.string() })),
});
const nextLinkWire = { "@odata.nextLink": z.string().nullish() };
const GrantsWire = z.object({
  value: z.array(
    z.object({
      id: branded(parseConsentId),
      consentType: z.string(),
      resourceId: branded(parseEntraServicePrincipalId),
      scope: z.string().nullish(),
    }),
  ),
  ...nextLinkWire,
});
const InheritableWire = z.object({
  value: z.array(
    z.object({
      resourceAppId: ClientIdWire,
      inheritableScopes: z.looseObject({ "@odata.type": z.string().nullish(), scopes: z.array(z.string()).nullish() }).nullish(),
    }),
  ),
  ...nextLinkWire,
});

type ScopeWire = z.infer<typeof ScopeWire>;
type ApplicationWire = z.infer<typeof ApplicationWire>;

// ── Calls ────────────────────────────────────────────────────────────────────

type Method = "GET" | "POST" | "PATCH" | "DELETE";

type Graph = {
  readonly origin: string;
  readonly beta: string;
  readonly v1: string;
  /** One call; a 2xx answer's body (undefined when empty), or the fault. */
  readonly call: (operation: string, method: Method, url: string, body?: unknown) => Promise<Result<unknown, DirectoryFault>>;
};

const GraphErrorWire = z.object({ error: z.object({ code: z.string().nullish(), message: z.string().nullish() }) });

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const requestOf = (method: Method): DirectoryRequest => (method === "GET" ? "read" : "write");

/** A body as JSON, `undefined` when empty or not JSON. */
const jsonOf = (text: string): unknown => {
  if (text.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined; // not JSON: a 2xx read fails its schema (unreadable); an error status keeps no code
  }
};

const graphOf = (deps: GraphOnboardingDeps): Graph => {
  const origin = deps.graphOrigin ?? "https://graph.microsoft.com";
  const fetchImpl = deps.fetch ?? (globalThis.fetch as AdminFetch);
  const call: Graph["call"] = async (operation, method, url, body) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${deps.token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let answer: { readonly status: number; readonly text: string };
    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      answer = { status: res.status, text: await res.text() };
    } catch (e) {
      // No answer, or one cut short: a write may or may not have landed, which the caller reconciles.
      return err({ kind: "unreachable", operation, request: requestOf(method), why: why(e) });
    }
    const json = jsonOf(answer.text);
    if (answer.status >= 200 && answer.status < 300) return ok(json);
    const error = GraphErrorWire.safeParse(json);
    return err({
      kind: "refused",
      operation,
      request: requestOf(method),
      status: answer.status,
      code: error.success ? (error.data.error.code ?? undefined) : undefined,
      message: error.success ? (error.data.error.message ?? undefined) : undefined,
    });
  };
  return { origin, beta: `${origin}/beta`, v1: `${origin}/v1.0`, call };
};

const unreadable = (operation: string, error: z.ZodError): DirectoryFault => ({
  kind: "unreadable",
  operation,
  why: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
});

/** One read parsed by `schema`, of an object that must exist. */
const readRequired = async <T>(graph: Graph, operation: string, url: string, schema: z.ZodType<T>): Promise<Result<T, DirectoryFault>> => {
  const answer = await graph.call(operation, "GET", url);
  if (!answer.ok) return answer;
  const parsed = schema.safeParse(answer.value);
  return parsed.success ? ok(parsed.data) : err(unreadable(operation, parsed.error));
};

/** One read parsed by `schema`; a 404 is `undefined` (the object does not exist). */
const readOptional = async <T>(graph: Graph, operation: string, url: string, schema: z.ZodType<T>): Promise<Result<T | undefined, DirectoryFault>> => {
  const read = await readRequired(graph, operation, url, schema);
  return !read.ok && read.error.kind === "refused" && read.error.status === 404 ? ok(undefined) : read;
};

/** Every page of a collection read, following `@odata.nextLink` only within the Graph origin. */
const readPages = async <T>(
  graph: Graph,
  operation: string,
  first: string,
  schema: z.ZodType<{ readonly value: readonly T[]; readonly "@odata.nextLink"?: string | null | undefined }>,
): Promise<Result<readonly T[], DirectoryFault>> => {
  const items: T[] = [];
  let url: string | undefined = first;
  while (url !== undefined) {
    const page: Result<z.infer<typeof schema>, DirectoryFault> = await readRequired(graph, operation, url, schema);
    if (!page.ok) return page;
    items.push(...page.value.value);
    const next: string | undefined = page.value["@odata.nextLink"] ?? undefined;
    if (next !== undefined && !next.startsWith(`${graph.origin}/`)) {
      return err({ kind: "unreadable", operation, why: "the next page is not on the Graph origin" });
    }
    url = next;
  }
  return ok(items);
};

// ── Reads ────────────────────────────────────────────────────────────────────

const exposedScopeOf = (scope: ScopeWire): ExposedScope => ({ id: scope.id, value: scope.value, adminOnly: scope.type === "Admin", enabled: scope.isEnabled === true });

const applicationOf = (wire: ApplicationWire): ObservedApplication => ({
  objectId: wire.id,
  identifierUris: wire.identifierUris,
  accessTokenVersion: wire.api.requestedAccessTokenVersion ?? null,
  scopes: wire.api.oauth2PermissionScopes.map(exposedScopeOf),
  preAuthorized: wire.api.preAuthorizedApplications.map((entry) => ({
    appId: entry.appId,
    permissionIds: [...new Set([...(entry.permissionIds ?? []), ...(entry.delegatedPermissionIds ?? [])])],
  })),
  requiredAccess: wire.requiredResourceAccess,
});

const applicationUrl = (graph: Graph, application: EntraApplicationObjectId): string => `${graph.beta}/applications/${encodeURIComponent(application)}`;

const inheritableUrl = (graph: Graph, application: EntraApplicationObjectId): string =>
  `${applicationUrl(graph, application)}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`;

/** The blueprint's inheritable rule for one managed resource, addressed by the resource's application id. */
const inheritableRuleUrl = (graph: Graph, application: EntraApplicationObjectId, resource: CapabilityResource): string =>
  `${inheritableUrl(graph, application)}/${ENTRA_RESOURCE_APPS[resource]}`;

/** Each managed resource's service principal and the permissions it publishes; a resource with none is absent. */
const resourcesOf = async (graph: Graph): Promise<Result<ReadonlyMap<CapabilityResource, ObservedResource>, DirectoryFault>> => {
  const resources = new Map<CapabilityResource, ObservedResource>();
  for (const resource of MANAGED_RESOURCES) {
    const url = `${graph.v1}/servicePrincipals(appId='${ENTRA_RESOURCE_APPS[resource]}')?$select=id,oauth2PermissionScopes`;
    const principal = await readOptional(graph, `read the ${resource} service principal`, url, ResourcePrincipalWire);
    if (!principal.ok) return principal;
    if (principal.value !== undefined) {
      const published = new Map(principal.value.oauth2PermissionScopes.map((scope) => [scope.value, scope.id] as const));
      resources.set(resource, { principalId: principal.value.id, published });
    }
  }
  return ok(resources);
};

type Consents = Pick<ObservedDirectory, "consents" | "userConsents">;

/** The consents `principal` holds on each managed resource: tenant-wide, and each one user's. */
const consentsOf = async (
  graph: Graph,
  principal: EntraServicePrincipalId,
  resources: ReadonlyMap<CapabilityResource, ObservedResource>,
): Promise<Result<Consents, DirectoryFault>> => {
  const grants = await readPages(graph, "read the delegated permission grants", `${graph.v1}/oauth2PermissionGrants?$filter=clientId eq '${principal}'`, GrantsWire);
  if (!grants.ok) return grants;
  const consents = new Map<CapabilityResource, ObservedConsent>();
  const userConsents: (ObservedConsent & { readonly resource: CapabilityResource })[] = [];
  for (const grant of grants.value) {
    const resource = MANAGED_RESOURCES.find((r) => resources.get(r)?.principalId === grant.resourceId);
    const consent = { id: grant.id, scopes: (grant.scope ?? "").split(" ").filter((s) => s !== "") };
    if (resource === undefined) continue; // another resource's consent: not onboarding's
    if (grant.consentType !== "AllPrincipals") userConsents.push({ ...consent, resource });
    else if (!consents.has(resource)) consents.set(resource, consent);
  }
  return ok({ consents, userConsents });
};

/** A blueprint's inheritable permissions on each managed resource. */
const inheritableOf = async (graph: Graph, application: EntraApplicationObjectId): Promise<Result<ReadonlyMap<CapabilityResource, InheritedScopes>, DirectoryFault>> => {
  const rules = await readPages(graph, "read the blueprint's inheritable permissions", inheritableUrl(graph, application), InheritableWire);
  if (!rules.ok) return rules;
  const inheritable = new Map<CapabilityResource, InheritedScopes>();
  for (const rule of rules.value) {
    const resource = MANAGED_RESOURCES.find((r) => ENTRA_RESOURCE_APPS[r] === rule.resourceAppId);
    if (resource === undefined) continue; // another resource's rule: not onboarding's
    const type = rule.inheritableScopes?.["@odata.type"] ?? "";
    inheritable.set(
      resource,
      type.endsWith("microsoft.graph.enumeratedScopes") ? { kind: "enumerated", scopes: rule.inheritableScopes?.scopes ?? [] } : { kind: "other", type },
    );
  }
  return ok(inheritable);
};

/** The fields of an application onboarding reads, and writes back merged. */
const APPLICATION_FIELDS = "$select=id,identifierUris,api,requiredResourceAccess";

const observe = (graph: Graph) => async (target: OnboardingTarget): Promise<Result<ObservedDirectory, DirectoryFault>> => {
  const app = await readOptional(graph, "read the audience application", `${graph.beta}/applications(appId='${target.audience}')?${APPLICATION_FIELDS}`, ApplicationWire);
  if (!app.ok) return app;
  const principal = await readOptional(graph, "read the audience service principal", `${graph.v1}/servicePrincipals(appId='${target.audience}')?$select=id`, PrincipalWire);
  if (!principal.ok) return principal;
  const resources = await resourcesOf(graph);
  if (!resources.ok) return resources;
  const consents: Result<Consents, DirectoryFault> =
    principal.value === undefined ? ok({ consents: new Map(), userConsents: [] }) : await consentsOf(graph, principal.value.id, resources.value);
  if (!consents.ok) return consents;
  const inheritable = target.model === "agent-id" && app.value !== undefined ? await inheritableOf(graph, app.value.id) : ok(new Map());
  if (!inheritable.ok) return inheritable;
  return ok({
    application: app.value === undefined ? undefined : applicationOf(app.value),
    principal: principal.value?.id,
    resources: resources.value,
    ...consents.value,
    inheritable: inheritable.value,
  });
};

// ── Writes ───────────────────────────────────────────────────────────────────

/** The managed scope, admin consent only and enabled, written over `held`'s own properties (or new, with consent texts naming the agent). */
const managedScopeWire = (target: OnboardingTarget, scope: ManagedScope, held: ScopeWire | undefined): Record<string, unknown> => ({
  adminConsentDisplayName: `Let ${target.agent} act for the signed-in user`,
  adminConsentDescription: `Lets the agent ${target.agent} act on behalf of the signed-in user, with that user's own rights.`,
  ...held,
  id: scope.id,
  value: scope.value,
  type: "Admin",
  isEnabled: true,
});

/**
 * Read the application just before writing a collection of it back merged:
 * `write` builds the body from what was read. A change Entra already holds by
 * then (an empty body, or none) sends nothing; it still counts as applied,
 * since Entra holds it.
 */
const readThenWrite = async (
  graph: Graph,
  operation: string,
  application: EntraApplicationObjectId,
  write: (held: ApplicationWire) => Record<string, unknown> | undefined,
): Promise<Result<unknown, DirectoryFault>> => {
  const held = await readRequired(graph, operation, `${applicationUrl(graph, application)}?${APPLICATION_FIELDS}`, ApplicationWire);
  if (!held.ok) return held;
  const body = write(held.value);
  return body === undefined || Object.keys(body).length === 0 ? ok(undefined) : graph.call(operation, "PATCH", applicationUrl(graph, application), body);
};

/** The fixes a configure-audience change names: the URI added, v2 tokens, the managed scope set over the one with its id (or added). */
const configureAudienceBody = (target: OnboardingTarget, change: Extract<OnboardingChange, { kind: "configure-audience" }>, held: ApplicationWire) => {
  const fixes = new Set(change.fixes);
  const scopes = held.api.oauth2PermissionScopes;
  const scopeFixed = fixes.has("scope-created") || fixes.has("scope-admin-only") || fixes.has("scope-enabled");
  const written = scopes.some((scope) => scope.id === change.scope.id)
    ? scopes.map((scope) => (scope.id === change.scope.id ? managedScopeWire(target, change.scope, scope) : scope))
    : [...scopes, managedScopeWire(target, change.scope, undefined)];
  const api = {
    ...(fixes.has("token-version") ? { requestedAccessTokenVersion: 2 } : {}),
    ...(scopeFixed ? { oauth2PermissionScopes: written } : {}),
  };
  const uris = held.identifierUris;
  return {
    ...(fixes.has("identifier-uri") && !holdsIdentifierUri(uris, change.identifierUri) ? { identifierUris: [...uris, change.identifierUri] } : {}),
    ...(Object.keys(api).length > 0 ? { api } : {}),
  };
};

/** The managed scope disabled, every other property and scope as read; nothing when the scope is gone. */
const disableScopeBody = (change: Extract<OnboardingChange, { kind: "disable-scope" }>, held: ApplicationWire) => {
  const scopes = held.api.oauth2PermissionScopes;
  return scopes.some((scope) => scope.id === change.scope.id)
    ? { api: { oauth2PermissionScopes: scopes.map((scope) => (scope.id === change.scope.id ? { ...scope, isEnabled: false } : scope)) } }
    : undefined;
};

const enumerated = (scopes: readonly string[]) => ({ "@odata.type": "microsoft.graph.enumeratedScopes", scopes });

const apply = (graph: Graph) => async (target: OnboardingTarget, change: OnboardingChange): Promise<Result<void, DirectoryFault>> => {
  const grantUrl = (consent: string) => `${graph.v1}/oauth2PermissionGrants/${encodeURIComponent(consent)}`;
  const written = await match(change)
    .with({ kind: "configure-audience" }, (c) => readThenWrite(graph, "expose the delegated scope", c.application, (held) => configureAudienceBody(target, c, held)))
    .with({ kind: "disable-scope" }, (c) => readThenWrite(graph, "disable the delegated scope", c.application, (held) => disableScopeBody(c, held)))
    .with({ kind: "pre-authorize" }, (c) =>
      readThenWrite(graph, "pre-authorize the clients", c.application, (held) => ({
        api: { preAuthorizedApplications: preAuthorizedWith(applicationOf(held).preAuthorized, c.scopeId, c.clients) },
      })))
    .with({ kind: "declare-required-access" }, (c) =>
      readThenWrite(graph, "declare the required access", c.application, (held) => ({
        requiredResourceAccess: requiredAccessWith(held.requiredResourceAccess, c.delegated),
      })))
    .with({ kind: "grant-consent" }, (c) =>
      graph.call(`grant consent on ${c.resource}`, "POST", `${graph.v1}/oauth2PermissionGrants`, {
        clientId: c.principal,
        consentType: "AllPrincipals",
        resourceId: c.resourcePrincipal,
        scope: c.scopes.join(" "),
      }))
    .with({ kind: "set-consent" }, (c) => graph.call(`set consent on ${c.resource}`, "PATCH", grantUrl(c.consent), { scope: c.scopes.join(" ") }))
    .with({ kind: "revoke-consent" }, (c) => graph.call(`revoke consent on ${c.resource}`, "DELETE", grantUrl(c.consent)))
    .with({ kind: "declare-inheritable" }, (c) =>
      c.exists
        ? graph.call(`declare inheritable on ${c.resource}`, "PATCH", inheritableRuleUrl(graph, c.application, c.resource), {
            inheritableScopes: enumerated(c.scopes),
          })
        : graph.call(`declare inheritable on ${c.resource}`, "POST", inheritableUrl(graph, c.application), {
            resourceAppId: ENTRA_RESOURCE_APPS[c.resource],
            inheritableScopes: enumerated(c.scopes),
          }))
    .with({ kind: "withdraw-inheritable" }, (c) =>
      graph.call(`withdraw inheritable on ${c.resource}`, "DELETE", inheritableRuleUrl(graph, c.application, c.resource)))
    .exhaustive();
  return written.ok ? ok(undefined) : written;
};

/** The Graph-backed onboarding directory. */
export const createGraphOnboardingDirectory = (deps: GraphOnboardingDeps): EntraOnboardingDirectory => {
  const graph = graphOf(deps);
  return { observe: observe(graph), apply: apply(graph) };
};
