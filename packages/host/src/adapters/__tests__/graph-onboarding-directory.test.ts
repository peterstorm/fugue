/**
 * The Graph onboarding directory (ADR-0109) against a recording fake fetch:
 * which requests observe makes and how it parses Graph's answers into an
 * ObservedDirectory, the request each OnboardingChange writes, and how every
 * failure becomes a DirectoryFault that never carries the bearer token.
 */

import { describe, expect, test } from "bun:test";
import { ENTRA_RESOURCE_APPS, type OnboardingChange, type OnboardingTarget } from "../../domain/agent-onboarding.js";
import { unwrap } from "../../domain/__tests__/fixtures.js";
import { createGraphOnboardingDirectory, type AdminFetch } from "../graph-onboarding-directory.js";
import { AGENTS, onboardingEnv, targetOf } from "../../domain/__tests__/onboarding-world.js";

const TOKEN = "eyJ.admin-token-never-shown.sig";
const ORIGIN = "https://graph.test";
const BETA = `${ORIGIN}/beta`;
const V1 = `${ORIGIN}/v1.0`;

type Answer = { readonly status: number; readonly body?: unknown };
type Sent = { readonly method: string; readonly url: string; readonly headers: Record<string, string>; readonly body: unknown };

/** A fetch answering `routes` by "METHOD url" (404 otherwise), recording every request. */
const fakeGraph = (routes: Readonly<Record<string, Answer | (() => never)>>) => {
  const sent: Sent[] = [];
  const fetch: AdminFetch = async (url, init) => {
    sent.push({ method: init.method, url, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const route = routes[`${init.method} ${url}`];
    if (typeof route === "function") return route();
    const answer: Answer = route ?? { status: 404, body: { error: { code: "Request_ResourceNotFound", message: "not found" } } };
    return { status: answer.status, text: async () => (answer.body === undefined ? "" : JSON.stringify(answer.body)) };
  };
  return { sent, directory: createGraphOnboardingDirectory({ token: TOKEN, fetch, graphOrigin: ORIGIN }) };
};

const agentIdTarget: OnboardingTarget = targetOf(onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"] } }), "fugue-agent-mail");
const appRegTarget: OnboardingTarget = targetOf(
  onboardingEnv({ model: "app-registration", delegated: { "msgraph:mail.send": ["Mail.Send"] } }),
  "fugue-agent-mail",
);
const BLUEPRINT = AGENTS["fugue-agent-mail"].blueprint;

const appUrl = (appId: string) => `${BETA}/applications(appId='${appId}')?$select=id,identifierUris,api,requiredResourceAccess`;
const spUrl = (appId: string) => `${V1}/servicePrincipals(appId='${appId}')?$select=id`;
const resourceUrl = (appId: string) => `${V1}/servicePrincipals(appId='${appId}')?$select=id,oauth2PermissionScopes`;
const grantsUrl = (principal: string) => `${V1}/oauth2PermissionGrants?$filter=clientId eq '${principal}'`;
const inheritableUrl = (objectId: string) => `${BETA}/applications/${objectId}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`;

const APPLICATION = {
  id: "app-obj",
  identifierUris: [`api://${BLUEPRINT}`],
  api: {
    requestedAccessTokenVersion: 2,
    oauth2PermissionScopes: [
      { id: "s1", value: "access_agent", type: "Admin", isEnabled: true, adminConsentDisplayName: "kept" },
      { id: "s2", value: "other", type: "User", isEnabled: false },
    ],
    preAuthorizedApplications: [
      { appId: "client-a", permissionIds: ["s1"] },
      { appId: "client-b", delegatedPermissionIds: ["s2"] },
    ],
  },
  requiredResourceAccess: [{ resourceAppId: ENTRA_RESOURCE_APPS.graph, resourceAccess: [{ id: "p-mail", type: "Scope" as const }] }],
};

const RESOURCES = {
  [`GET ${resourceUrl(ENTRA_RESOURCE_APPS.graph)}`]: {
    status: 200,
    body: { id: "graph-sp", oauth2PermissionScopes: [{ id: "p-mail", value: "Mail.Send" }, { id: "p-off", value: "offline_access" }] },
  },
  [`GET ${resourceUrl(ENTRA_RESOURCE_APPS.dynamics)}`]: {
    status: 200,
    body: { id: "dv-sp", oauth2PermissionScopes: [{ id: "p-imp", value: "user_impersonation" }] },
  },
};

const fullTenant = (audience: string) => ({
  [`GET ${appUrl(audience)}`]: { status: 200, body: APPLICATION },
  [`GET ${spUrl(audience)}`]: { status: 200, body: { id: "aud-sp" } },
  ...RESOURCES,
  [`GET ${grantsUrl("aud-sp")}`]: {
    status: 200,
    body: {
      value: [
        { id: "g-user", consentType: "Principal", resourceId: "graph-sp", scope: "Mail.ReadWrite" },
        { id: "g-graph", consentType: "AllPrincipals", resourceId: "graph-sp", scope: " offline_access  Mail.Send " },
      ],
      "@odata.nextLink": `${V1}/grants-page-2`,
    },
  },
  [`GET ${V1}/grants-page-2`]: {
    status: 200,
    body: { value: [{ id: "g-dv", consentType: "AllPrincipals", resourceId: "dv-sp", scope: "user_impersonation" }] },
  },
  [`GET ${inheritableUrl("app-obj")}`]: {
    status: 200,
    body: {
      value: [
        { resourceAppId: ENTRA_RESOURCE_APPS.graph, inheritableScopes: { "@odata.type": "#microsoft.graph.enumeratedScopes", scopes: ["Mail.Send", "offline_access"] } },
        { resourceAppId: ENTRA_RESOURCE_APPS.dynamics, inheritableScopes: { "@odata.type": "#microsoft.graph.allAllowedScopes" } },
      ],
    },
  },
});

describe("observe", () => {
  test("reads the audience, its principal, the resources, every page of consents and, under agent-id, inheritance", async () => {
    const { directory, sent } = fakeGraph(fullTenant(BLUEPRINT));
    const observed = unwrap(await directory.observe(agentIdTarget));
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET ${appUrl(BLUEPRINT)}`,
      `GET ${spUrl(BLUEPRINT)}`,
      `GET ${resourceUrl(ENTRA_RESOURCE_APPS.graph)}`,
      `GET ${resourceUrl(ENTRA_RESOURCE_APPS.dynamics)}`,
      `GET ${grantsUrl("aud-sp")}`,
      `GET ${V1}/grants-page-2`,
      `GET ${inheritableUrl("app-obj")}`,
    ]);
    expect(observed.application).toEqual({
      objectId: "app-obj",
      identifierUris: [`api://${BLUEPRINT}`],
      accessTokenVersion: 2,
      scopes: [
        { id: "s1", value: "access_agent", adminOnly: true, enabled: true, wire: APPLICATION.api.oauth2PermissionScopes[0]! },
        { id: "s2", value: "other", adminOnly: false, enabled: false, wire: APPLICATION.api.oauth2PermissionScopes[1]! },
      ],
      preAuthorized: [
        { appId: "client-a", permissionIds: ["s1"] },
        { appId: "client-b", permissionIds: ["s2"] },
      ],
      requiredAccess: APPLICATION.requiredResourceAccess,
    });
    expect(observed.principal).toBe("aud-sp");
    expect(observed.resources.get("graph")).toEqual({ principalId: "graph-sp", published: new Map([["Mail.Send", "p-mail"], ["offline_access", "p-off"]]) });
    expect(observed.consents).toEqual(
      new Map([
        ["graph", { id: "g-graph", scopes: ["offline_access", "Mail.Send"] }],
        ["dynamics", { id: "g-dv", scopes: ["user_impersonation"] }],
      ]),
    );
    expect(observed.inheritable).toEqual(
      new Map([
        [ENTRA_RESOURCE_APPS.graph, { kind: "enumerated", scopes: ["Mail.Send", "offline_access"] }],
        [ENTRA_RESOURCE_APPS.dynamics, { kind: "other", type: "#microsoft.graph.allAllowedScopes" }],
      ]),
    );
  });

  test("under app-registration inheritance is never read", async () => {
    const audience = appRegTarget.audience;
    const { directory, sent } = fakeGraph(fullTenant(audience));
    const observed = unwrap(await directory.observe(appRegTarget));
    expect(sent.some((s) => s.url.includes("inheritablePermissions"))).toBe(false);
    expect(observed.inheritable.size).toBe(0);
  });

  test("an audience, principal or resource Entra does not hold (404) is absent, and no consent is read without a principal", async () => {
    const { directory, sent } = fakeGraph({ [`GET ${resourceUrl(ENTRA_RESOURCE_APPS.graph)}`]: RESOURCES[`GET ${resourceUrl(ENTRA_RESOURCE_APPS.graph)}`]! });
    const observed = unwrap(await directory.observe(agentIdTarget));
    expect(observed.application).toBeUndefined();
    expect(observed.principal).toBeUndefined();
    expect([...observed.resources.keys()]).toEqual(["graph"]);
    expect(observed.consents.size).toBe(0);
    expect(sent.some((s) => s.url.includes("oauth2PermissionGrants") || s.url.includes("inheritablePermissions"))).toBe(false);
  });

  test("an error status is refused with Graph's code and message, naming the operation, never the token", async () => {
    const { directory } = fakeGraph({
      [`GET ${appUrl(BLUEPRINT)}`]: { status: 403, body: { error: { code: "Authorization_RequestDenied", message: "Insufficient privileges" } } },
    });
    const observed = await directory.observe(agentIdTarget);
    expect(observed).toEqual({
      ok: false,
      error: { kind: "refused", operation: "read the audience application", status: 403, code: "Authorization_RequestDenied", message: "Insufficient privileges" },
    });
    expect(JSON.stringify(observed)).not.toContain(TOKEN);
  });

  test("an error status without Graph's error body is refused with no code or message", async () => {
    const { directory } = fakeGraph({ [`GET ${appUrl(BLUEPRINT)}`]: { status: 503 } });
    expect(await directory.observe(agentIdTarget)).toEqual({
      ok: false,
      error: { kind: "refused", operation: "read the audience application", status: 503, code: undefined, message: undefined },
    });
  });

  test("a 2xx body that is not the expected shape is unreadable, naming the field", async () => {
    const { directory } = fakeGraph({ [`GET ${appUrl(BLUEPRINT)}`]: { status: 200, body: { identifierUris: "not-a-list" } } });
    const observed = await directory.observe(agentIdTarget);
    expect(observed.ok).toBe(false);
    expect(!observed.ok && observed.error).toMatchObject({ kind: "unreadable", operation: "read the audience application" });
    expect(!observed.ok && observed.error.kind === "unreadable" && observed.error.why).toContain("id");
  });

  test("a transport fault is unreachable, naming the operation", async () => {
    const { directory } = fakeGraph({
      [`GET ${appUrl(BLUEPRINT)}`]: () => {
        throw new Error("socket hang up");
      },
    });
    expect(await directory.observe(agentIdTarget)).toEqual({
      ok: false,
      error: { kind: "unreachable", operation: "read the audience application", why: "socket hang up" },
    });
  });
});

describe("apply: each change is one Graph request", () => {
  const cases: readonly (readonly [OnboardingChange, string, string, unknown])[] = [
    [
      { kind: "configure-audience", application: "obj", identifierUris: ["api://x"], accessTokenVersion: 2, scopes: [{ id: "s1" }], fixes: ["token-version"] },
      "PATCH",
      `${BETA}/applications/obj`,
      { identifierUris: ["api://x"], api: { requestedAccessTokenVersion: 2, oauth2PermissionScopes: [{ id: "s1" }] } },
    ],
    [
      { kind: "pre-authorize", application: "obj", preAuthorized: [{ appId: "c", permissionIds: ["s1"] }], added: ["c"], removed: [] },
      "PATCH",
      `${BETA}/applications/obj`,
      { api: { preAuthorizedApplications: [{ appId: "c", permissionIds: ["s1"] }] } },
    ],
    [
      {
        kind: "declare-required-access",
        application: "obj",
        requiredAccess: [{ resourceAppId: "r", resourceAccess: [{ id: "p", type: "Scope" }] }],
        resources: ["graph"],
      },
      "PATCH",
      `${BETA}/applications/obj`,
      { requiredResourceAccess: [{ resourceAppId: "r", resourceAccess: [{ id: "p", type: "Scope" }] }] },
    ],
    [
      { kind: "grant-consent", resource: "graph", principal: "sp", resourcePrincipal: "graph-sp", scopes: ["Mail.Send", "offline_access"] },
      "POST",
      `${V1}/oauth2PermissionGrants`,
      { clientId: "sp", consentType: "AllPrincipals", resourceId: "graph-sp", scope: "Mail.Send offline_access" },
    ],
    [
      { kind: "set-consent", resource: "graph", consent: "g1", scopes: ["Mail.Send"], added: [], removed: ["Mail.ReadWrite"] },
      "PATCH",
      `${V1}/oauth2PermissionGrants/g1`,
      { scope: "Mail.Send" },
    ],
    [{ kind: "revoke-consent", resource: "dynamics", consent: "g2", removed: ["user_impersonation"] }, "DELETE", `${V1}/oauth2PermissionGrants/g2`, undefined],
    [
      { kind: "declare-inheritable", application: "obj", resource: "graph", scopes: ["Mail.Send"], exists: false },
      "POST",
      inheritableUrl("obj"),
      { resourceAppId: ENTRA_RESOURCE_APPS.graph, inheritableScopes: { "@odata.type": "microsoft.graph.enumeratedScopes", scopes: ["Mail.Send"] } },
    ],
    [
      { kind: "declare-inheritable", application: "obj", resource: "dynamics", scopes: ["user_impersonation"], exists: true },
      "PATCH",
      `${inheritableUrl("obj")}/${ENTRA_RESOURCE_APPS.dynamics}`,
      { inheritableScopes: { "@odata.type": "microsoft.graph.enumeratedScopes", scopes: ["user_impersonation"] } },
    ],
    [
      { kind: "withdraw-inheritable", application: "obj", resource: "graph" },
      "DELETE",
      `${inheritableUrl("obj")}/${ENTRA_RESOURCE_APPS.graph}`,
      undefined,
    ],
  ];

  for (const [change, method, url, body] of cases) {
    test(`${change.kind}${change.kind === "declare-inheritable" ? (change.exists ? " (existing)" : " (new)") : ""}: ${method}`, async () => {
      const { directory, sent } = fakeGraph({ [`${method} ${url}`]: { status: method === "POST" ? 201 : 204 } });
      expect(await directory.apply(agentIdTarget, change)).toEqual({ ok: true, value: undefined });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ method, url, body });
      expect(sent[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(sent[0]?.headers).toEqual({
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      });
    });
  }

  test("a refused write names its operation and Graph's error", async () => {
    const { directory } = fakeGraph({
      [`POST ${V1}/oauth2PermissionGrants`]: { status: 409, body: { error: { code: "Request_MultipleObjectsWithSameKeyValue", message: "exists" } } },
    });
    const change: OnboardingChange = { kind: "grant-consent", resource: "graph", principal: "sp", resourcePrincipal: "graph-sp", scopes: ["Mail.Send"] };
    const written = await directory.apply(agentIdTarget, change);
    expect(written).toEqual({
      ok: false,
      error: { kind: "refused", operation: "grant consent on graph", status: 409, code: "Request_MultipleObjectsWithSameKeyValue", message: "exists" },
    });
    expect(JSON.stringify(written)).not.toContain(TOKEN);
  });
});
