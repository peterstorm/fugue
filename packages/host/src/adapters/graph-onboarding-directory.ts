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
 * Every answer is parsed, never cast: a 2xx body this module cannot read is
 * `unreadable`, an error status `refused` (with Graph's error code and
 * message), and a transport fault or timeout `unreachable`. A scope is kept as
 * Graph returned it, every field included, so writing the application's
 * scopes back changes only the one onboarding manages. The bearer token is
 * sent in the Authorization header only; no fault or line carries it.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import {
  ENTRA_RESOURCE_APPS,
  MANAGED_RESOURCES,
  type InheritedScopes,
  type ObservedApplication,
  type ObservedConsent,
  type ObservedDirectory,
  type ObservedResource,
  type OnboardingChange,
  type OnboardingTarget,
} from "../domain/agent-onboarding.js";
import type { DirectoryFault, EntraOnboardingDirectory } from "../domain/port/entra-onboarding-directory.js";
import type { CapabilityResource } from "../domain/run-authority-contract.js";

/** The minimal `fetch` surface this adapter uses, injected for network-free tests. */
export type AdminFetch = (
  url: string,
  init: {
    readonly method: "GET" | "POST" | "PATCH" | "DELETE";
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly status: number; readonly text: () => Promise<string> }>;

export type GraphOnboardingDeps = {
  /** An Entra administrator's Graph access token. */
  readonly token: string;
  readonly fetch?: AdminFetch;
  /** Each call's deadline. */
  readonly timeoutMs?: number;
  /** The Graph origin; a test may point it elsewhere. */
  readonly graphOrigin?: string;
};

const DEFAULT_TIMEOUT_MS = 30_000;

// ── Wire shapes ──────────────────────────────────────────────────────────────

const ScopeWire = z.looseObject({ id: z.string(), value: z.string(), type: z.string().nullish(), isEnabled: z.boolean().nullish() });
const PreAuthorizationWire = z.looseObject({
  appId: z.string(),
  permissionIds: z.array(z.string()).nullish(),
  delegatedPermissionIds: z.array(z.string()).nullish(),
});
const ApplicationWire = z.object({
  id: z.string(),
  identifierUris: z.array(z.string()).nullish(),
  api: z
    .object({
      requestedAccessTokenVersion: z.number().nullish(),
      oauth2PermissionScopes: z.array(ScopeWire).nullish(),
      preAuthorizedApplications: z.array(PreAuthorizationWire).nullish(),
    })
    .nullish(),
  requiredResourceAccess: z
    .array(z.object({ resourceAppId: z.string(), resourceAccess: z.array(z.object({ id: z.string(), type: z.enum(["Scope", "Role"]) })) }))
    .nullish(),
});
const PrincipalWire = z.object({
  id: z.string(),
  oauth2PermissionScopes: z.array(z.object({ id: z.string(), value: z.string() })).nullish(),
});
const GrantsWire = z.object({
  value: z.array(z.object({ id: z.string(), consentType: z.string().nullish(), resourceId: z.string(), scope: z.string().nullish() })),
  "@odata.nextLink": z.string().nullish(),
});
const InheritableWire = z.object({
  value: z.array(
    z.object({
      resourceAppId: z.string(),
      inheritableScopes: z.looseObject({ "@odata.type": z.string().nullish(), scopes: z.array(z.string()).nullish() }).nullish(),
    }),
  ),
});

// ── Calls ────────────────────────────────────────────────────────────────────

type Graph = {
  readonly beta: string;
  readonly v1: string;
  /** One call; a 2xx answer's body (undefined when empty), or the fault. */
  readonly call: (
    operation: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    body?: unknown,
  ) => Promise<Result<unknown, DirectoryFault>>;
};

const graphOf = (deps: GraphOnboardingDeps): Graph => {
  const origin = deps.graphOrigin ?? "https://graph.microsoft.com";
  const fetchImpl = deps.fetch ?? (globalThis.fetch as AdminFetch);
  const call: Graph["call"] = async (operation, method, url, body) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${deps.token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const answered = await fetchImpl(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    }).then(
      async (res) => ok({ status: res.status, text: await res.text() }),
      (e: unknown) => err<DirectoryFault>({ kind: "unreachable", operation, why: e instanceof Error ? e.message : String(e) }),
    );
    if (!answered.ok) return answered;
    const { status, text } = answered.value;
    const json = jsonOf(text);
    if (status >= 200 && status < 300) return ok(json);
    const error = GraphErrorWire.safeParse(json);
    return err({
      kind: "refused",
      operation,
      status,
      code: error.success ? (error.data.error.code ?? undefined) : undefined,
      message: error.success ? (error.data.error.message ?? undefined) : undefined,
    });
  };
  return { beta: `${origin}/beta`, v1: `${origin}/v1.0`, call };
};

const GraphErrorWire = z.object({ error: z.object({ code: z.string().nullish(), message: z.string().nullish() }) });

/** A body as JSON, `undefined` when empty or not JSON. */
const jsonOf = (text: string): unknown => {
  if (text.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
};

/** One read parsed by `schema`; a 404 is `undefined` (the object does not exist). */
const readOptional = async <T>(graph: Graph, operation: string, url: string, schema: z.ZodType<T>): Promise<Result<T | undefined, DirectoryFault>> => {
  const answer = await graph.call(operation, "GET", url);
  if (!answer.ok) return answer.error.kind === "refused" && answer.error.status === 404 ? ok(undefined) : answer;
  const parsed = schema.safeParse(answer.value);
  return parsed.success ? ok(parsed.data) : err({ kind: "unreadable", operation, why: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
};

/** One read that must exist. */
const readRequired = async <T>(graph: Graph, operation: string, url: string, schema: z.ZodType<T>): Promise<Result<T, DirectoryFault>> => {
  const read = await readOptional(graph, operation, url, schema);
  if (!read.ok || read.value !== undefined) return read as Result<T, DirectoryFault>;
  return err({ kind: "refused", operation, status: 404, code: undefined, message: "not found" });
};

// ── Reads ────────────────────────────────────────────────────────────────────

const applicationOf = (wire: z.infer<typeof ApplicationWire>): ObservedApplication => ({
  objectId: wire.id,
  identifierUris: wire.identifierUris ?? [],
  accessTokenVersion: wire.api?.requestedAccessTokenVersion ?? null,
  scopes: (wire.api?.oauth2PermissionScopes ?? []).map((scope) => ({
    id: scope.id,
    value: scope.value,
    adminOnly: scope.type === "Admin",
    enabled: scope.isEnabled === true,
    wire: scope,
  })),
  preAuthorized: (wire.api?.preAuthorizedApplications ?? []).map((entry) => ({
    appId: entry.appId,
    permissionIds: entry.permissionIds ?? entry.delegatedPermissionIds ?? [],
  })),
  requiredAccess: wire.requiredResourceAccess ?? [],
});

/** Each managed resource's service principal and the permissions it publishes; a resource with none is absent. */
const resourcesOf = async (graph: Graph): Promise<Result<ReadonlyMap<CapabilityResource, ObservedResource>, DirectoryFault>> => {
  const resources = new Map<CapabilityResource, ObservedResource>();
  for (const resource of MANAGED_RESOURCES) {
    const url = `${graph.v1}/servicePrincipals(appId='${ENTRA_RESOURCE_APPS[resource]}')?$select=id,oauth2PermissionScopes`;
    const principal = await readOptional(graph, `read the ${resource} service principal`, url, PrincipalWire);
    if (!principal.ok) return principal;
    if (principal.value !== undefined) {
      const published = new Map((principal.value.oauth2PermissionScopes ?? []).map((scope) => [scope.value, scope.id] as const));
      resources.set(resource, { principalId: principal.value.id, published });
    }
  }
  return ok(resources);
};

/** The tenant-wide consents `principal` holds on each managed resource, following every page. */
const consentsOf = async (
  graph: Graph,
  principal: string,
  resources: ReadonlyMap<CapabilityResource, ObservedResource>,
): Promise<Result<ReadonlyMap<CapabilityResource, ObservedConsent>, DirectoryFault>> => {
  const consents = new Map<CapabilityResource, ObservedConsent>();
  let url: string | undefined = `${graph.v1}/oauth2PermissionGrants?$filter=clientId eq '${principal}'`;
  while (url !== undefined) {
    const page: Result<z.infer<typeof GrantsWire>, DirectoryFault> = await readRequired(graph, "read the delegated permission grants", url, GrantsWire);
    if (!page.ok) return page;
    for (const grant of page.value.value.filter((g) => g.consentType === "AllPrincipals")) {
      const resource = MANAGED_RESOURCES.find((r) => resources.get(r)?.principalId === grant.resourceId);
      if (resource !== undefined && !consents.has(resource)) {
        consents.set(resource, { id: grant.id, scopes: (grant.scope ?? "").split(" ").filter((s) => s !== "") });
      }
    }
    url = page.value["@odata.nextLink"] ?? undefined;
  }
  return ok(consents);
};

/** A blueprint's inheritable permissions, keyed by resource application id. */
const inheritableOf = async (graph: Graph, application: string): Promise<Result<ReadonlyMap<string, InheritedScopes>, DirectoryFault>> => {
  const url = `${graph.beta}/applications/${application}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`;
  const read = await readRequired(graph, "read the blueprint's inheritable permissions", url, InheritableWire);
  if (!read.ok) return read;
  return ok(new Map(read.value.value.map((entry) => {
    const type = entry.inheritableScopes?.["@odata.type"] ?? "";
    const inherited: InheritedScopes = type.endsWith("microsoft.graph.enumeratedScopes")
      ? { kind: "enumerated", scopes: entry.inheritableScopes?.scopes ?? [] }
      : { kind: "other", type };
    return [entry.resourceAppId, inherited] as const;
  })));
};

const observe = (graph: Graph) => async (target: OnboardingTarget): Promise<Result<ObservedDirectory, DirectoryFault>> => {
  const app = await readOptional(graph, "read the audience application", `${graph.beta}/applications(appId='${target.audience}')?$select=id,identifierUris,api,requiredResourceAccess`, ApplicationWire);
  if (!app.ok) return app;
  const principal = await readOptional(graph, "read the audience service principal", `${graph.v1}/servicePrincipals(appId='${target.audience}')?$select=id`, PrincipalWire);
  if (!principal.ok) return principal;
  const resources = await resourcesOf(graph);
  if (!resources.ok) return resources;
  const consents = principal.value === undefined ? ok(new Map<CapabilityResource, ObservedConsent>()) : await consentsOf(graph, principal.value.id, resources.value);
  if (!consents.ok) return consents;
  const inheritable = target.model === "agent-id" && app.value !== undefined ? await inheritableOf(graph, app.value.id) : ok(new Map<string, InheritedScopes>());
  if (!inheritable.ok) return inheritable;
  return ok({
    application: app.value === undefined ? undefined : applicationOf(app.value),
    principal: principal.value?.id,
    resources: resources.value,
    consents: consents.value,
    inheritable: inheritable.value,
  });
};

// ── Writes ───────────────────────────────────────────────────────────────────

const enumerated = (scopes: readonly string[]) => ({ "@odata.type": "microsoft.graph.enumeratedScopes", scopes });

const apply = (graph: Graph) => async (_target: OnboardingTarget, change: OnboardingChange): Promise<Result<void, DirectoryFault>> => {
  const inheritable = (application: string) => `${graph.beta}/applications/${application}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`;
  const written = await match(change)
    .with({ kind: "configure-audience" }, (c) =>
      graph.call("expose the delegated scope", "PATCH", `${graph.beta}/applications/${c.application}`, {
        identifierUris: c.identifierUris,
        api: { requestedAccessTokenVersion: c.accessTokenVersion, oauth2PermissionScopes: c.scopes },
      }))
    .with({ kind: "pre-authorize" }, (c) =>
      graph.call("pre-authorize the clients", "PATCH", `${graph.beta}/applications/${c.application}`, {
        api: { preAuthorizedApplications: c.preAuthorized.map((p) => ({ appId: p.appId, permissionIds: p.permissionIds })) },
      }))
    .with({ kind: "declare-required-access" }, (c) =>
      graph.call("declare the required access", "PATCH", `${graph.beta}/applications/${c.application}`, { requiredResourceAccess: c.requiredAccess }))
    .with({ kind: "grant-consent" }, (c) =>
      graph.call(`grant consent on ${c.resource}`, "POST", `${graph.v1}/oauth2PermissionGrants`, {
        clientId: c.principal,
        consentType: "AllPrincipals",
        resourceId: c.resourcePrincipal,
        scope: c.scopes.join(" "),
      }))
    .with({ kind: "set-consent" }, (c) =>
      graph.call(`set consent on ${c.resource}`, "PATCH", `${graph.v1}/oauth2PermissionGrants/${c.consent}`, { scope: c.scopes.join(" ") }))
    .with({ kind: "revoke-consent" }, (c) => graph.call(`revoke consent on ${c.resource}`, "DELETE", `${graph.v1}/oauth2PermissionGrants/${c.consent}`))
    .with({ kind: "declare-inheritable" }, (c) =>
      c.exists
        ? graph.call(`declare inheritable on ${c.resource}`, "PATCH", `${inheritable(c.application)}/${ENTRA_RESOURCE_APPS[c.resource]}`, { inheritableScopes: enumerated(c.scopes) })
        : graph.call(`declare inheritable on ${c.resource}`, "POST", inheritable(c.application), {
            resourceAppId: ENTRA_RESOURCE_APPS[c.resource],
            inheritableScopes: enumerated(c.scopes),
          }))
    .with({ kind: "withdraw-inheritable" }, (c) =>
      graph.call(`withdraw inheritable on ${c.resource}`, "DELETE", `${inheritable(c.application)}/${ENTRA_RESOURCE_APPS[c.resource]}`))
    .exhaustive();
  return written.ok ? ok(undefined) : written;
};

/** The Graph-backed onboarding directory. */
export const createGraphOnboardingDirectory = (deps: GraphOnboardingDeps): EntraOnboardingDirectory => {
  const graph = graphOf(deps);
  return { observe: observe(graph), apply: apply(graph) };
};
