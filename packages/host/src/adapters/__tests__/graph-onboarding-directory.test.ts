/**
 * The Graph onboarding directory (ADR-0109) against a recording fake fetch:
 * which requests observe makes and how it parses Graph's answers into an
 * ObservedDirectory (ids into their brands, every page within the Graph
 * origin, tenant-wide and one-user consents), the requests each
 * OnboardingChange writes (a collection Graph replaces whole read just
 * before, then written back with only the managed part set), and how every
 * failure becomes a DirectoryFault naming the request that failed and never
 * carrying the bearer token: an error status, a body this module cannot
 * read, a selected collection Graph leaves out, an id not in Graph's form, a
 * next page off the Graph origin, no answer, and a body cut short.
 */

import { describe, expect, test } from "bun:test";
import { ENTRA_RESOURCE_APPS, type OnboardingChange, type OnboardingTarget } from "../../domain/agent-onboarding.js";
import { unwrap } from "../../domain/__tests__/fixtures.js";
import {
  AGENTS,
  applicationObjectId,
  clientId,
  consentId,
  onboardingEnv,
  permissionId,
  servicePrincipalId,
  targetOf,
  TENANT,
} from "../../domain/__tests__/onboarding-world.js";
import { checkAdminToken } from "../../domain/onboard-agent-command.js";
import type { EntraTenantId } from "../../domain/run-authority-contract.js";
import { createGraphOnboardingDirectory, type AdminFetch } from "../graph-onboarding-directory.js";

const NOW = new Date("2026-12-06T12:00:00Z");
const RAW_TOKEN = `e30.${Buffer.from(JSON.stringify({ tid: TENANT, aud: "https://graph.microsoft.com", exp: NOW.getTime() / 1000 + 3600, note: "never-shown" })).toString("base64url")}.sig`;
const TOKEN = unwrap(checkAdminToken(RAW_TOKEN, TENANT as EntraTenantId, NOW));
const ORIGIN = "https://graph.test";
const BETA = `${ORIGIN}/beta`;
const V1 = `${ORIGIN}/v1.0`;

type Answer = { readonly status: number; readonly body?: unknown; readonly bodyFails?: string };
type Sent = { readonly method: string; readonly url: string; readonly headers: Record<string, string>; readonly body: unknown };

/** A fetch answering `routes` by "METHOD url" (404 otherwise), recording every request. */
const fakeGraph = (routes: Readonly<Record<string, Answer | (() => never)>>) => {
  const sent: Sent[] = [];
  const fetch: AdminFetch = async (url, init) => {
    sent.push({ method: init.method, url, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    expect(init.redirect).toBe("error"); // a redirect must never carry the token off the Graph origin
    const route = routes[`${init.method} ${url}`];
    if (typeof route === "function") return route();
    const answer: Answer = route ?? { status: 404, body: { error: { code: "Request_ResourceNotFound", message: "not found" } } };
    return {
      status: answer.status,
      text: async () => {
        if (answer.bodyFails !== undefined) throw new Error(answer.bodyFails);
        return answer.body === undefined ? "" : JSON.stringify(answer.body);
      },
    };
  };
  return { sent, directory: createGraphOnboardingDirectory({ token: TOKEN, fetch, graphOrigin: ORIGIN }) };
};

const agentIdTarget: OnboardingTarget = targetOf(onboardingEnv({ delegated: { "msgraph:mail.send": ["Mail.Send"] } }), "fugue-agent-mail");
const appRegTarget: OnboardingTarget = targetOf(
  onboardingEnv({ model: "app-registration", delegated: { "msgraph:mail.send": ["Mail.Send"] } }),
  "fugue-agent-mail",
);
const BLUEPRINT = AGENTS["fugue-agent-mail"].blueprint;

// Graph's ids: GUIDs, except a grant's.
const APP_OBJ = "a0000000-0000-4000-8000-000000000001";
const AUD_SP = "a0000000-0000-4000-8000-000000000002";
const GRAPH_SP = "a0000000-0000-4000-8000-000000000003";
const DV_SP = "a0000000-0000-4000-8000-000000000004";
const S1 = "b0000000-0000-4000-8000-000000000001";
const S2 = "b0000000-0000-4000-8000-000000000002";
const P_MAIL = "c0000000-0000-4000-8000-000000000001";
const P_OFF = "c0000000-0000-4000-8000-000000000002";
const P_IMP = "c0000000-0000-4000-8000-000000000003";
const CLIENT_A = "d0000000-0000-4000-8000-00000000000a";
const CLIENT_B = "d0000000-0000-4000-8000-00000000000b";

const appUrl = (appId: string) => `${BETA}/applications(appId='${appId}')?$select=id,identifierUris,api,requiredResourceAccess`;
const spUrl = (appId: string) => `${V1}/servicePrincipals(appId='${appId}')?$select=id`;
const resourceUrl = (appId: string) => `${V1}/servicePrincipals(appId='${appId}')?$select=id,oauth2PermissionScopes`;
const grantsUrl = (principal: string) => `${V1}/oauth2PermissionGrants?$filter=clientId eq '${principal}'`;
const objUrl = (objectId: string) => `${BETA}/applications/${objectId}`;
const inheritableUrl = (objectId: string) => `${objUrl(objectId)}/microsoft.graph.agentIdentityBlueprint/inheritablePermissions`;

const SCOPE_1 = { id: S1, value: "access_agent", type: "Admin", isEnabled: true, adminConsentDisplayName: "kept" };
const SCOPE_2 = { id: S2, value: "other", type: "User", isEnabled: false, userConsentDisplayName: "kept too" };

const APPLICATION = {
  id: APP_OBJ,
  identifierUris: [`api://${BLUEPRINT}`],
  api: {
    requestedAccessTokenVersion: 2,
    oauth2PermissionScopes: [SCOPE_1, SCOPE_2],
    preAuthorizedApplications: [
      { appId: CLIENT_A.toUpperCase(), permissionIds: [S1] },
      { appId: CLIENT_B, permissionIds: [], delegatedPermissionIds: [S2] },
    ],
  },
  requiredResourceAccess: [{ resourceAppId: ENTRA_RESOURCE_APPS.graph, resourceAccess: [{ id: P_MAIL, type: "Scope" as const }] }],
};

const RESOURCES = {
  [`GET ${resourceUrl(ENTRA_RESOURCE_APPS.graph)}`]: {
    status: 200,
    body: { id: GRAPH_SP, oauth2PermissionScopes: [{ id: P_MAIL, value: "Mail.Send" }, { id: P_OFF, value: "offline_access" }] },
  },
  [`GET ${resourceUrl(ENTRA_RESOURCE_APPS.dynamics)}`]: {
    status: 200,
    body: { id: DV_SP, oauth2PermissionScopes: [{ id: P_IMP, value: "user_impersonation" }] },
  },
};

const UNMANAGED_APP = "00000003-0000-0ff1-ce00-000000000000";

const fullTenant = (audience: string) => ({
  [`GET ${appUrl(audience)}`]: { status: 200, body: APPLICATION },
  [`GET ${spUrl(audience)}`]: { status: 200, body: { id: AUD_SP } },
  ...RESOURCES,
  [`GET ${grantsUrl(AUD_SP)}`]: {
    status: 200,
    body: {
      value: [
        { id: "g-user", consentType: "Principal", principalId: "e0000000-0000-4000-8000-000000000001", resourceId: GRAPH_SP, scope: "Mail.ReadWrite" },
        { id: "g-graph", consentType: "AllPrincipals", resourceId: GRAPH_SP, scope: " offline_access  Mail.Send " },
        { id: "g-other", consentType: "AllPrincipals", resourceId: "e0000000-0000-4000-8000-0000000000ff", scope: "AllSites.Read" },
      ],
      "@odata.nextLink": `${V1}/grants-page-2`,
    },
  },
  [`GET ${V1}/grants-page-2`]: {
    status: 200,
    body: { value: [{ id: "g-dv", consentType: "AllPrincipals", resourceId: DV_SP, scope: "user_impersonation" }] },
  },
  [`GET ${inheritableUrl(APP_OBJ)}`]: {
    status: 200,
    body: {
      value: [{ resourceAppId: ENTRA_RESOURCE_APPS.graph, inheritableScopes: { "@odata.type": "#microsoft.graph.enumeratedScopes", scopes: ["Mail.Send", "offline_access"] } }],
      "@odata.nextLink": `${BETA}/inheritable-page-2`,
    },
  },
  [`GET ${BETA}/inheritable-page-2`]: {
    status: 200,
    body: {
      value: [
        { resourceAppId: ENTRA_RESOURCE_APPS.dynamics.toUpperCase(), inheritableScopes: { "@odata.type": "#microsoft.graph.allAllowedScopes" } },
        { resourceAppId: UNMANAGED_APP, inheritableScopes: { "@odata.type": "#microsoft.graph.enumeratedScopes", scopes: ["AllSites.Read"] } },
      ],
    },
  },
});

const failureOf = async (routes: Parameters<typeof fakeGraph>[0], target: OnboardingTarget = agentIdTarget) => {
  const observed = await fakeGraph(routes).directory.observe(target);
  if (observed.ok) throw new Error("expected a fault");
  expect(JSON.stringify(observed)).not.toContain(TOKEN);
  return observed.error;
};

describe("observe", () => {
  test("reads the audience, its principal, the resources, every page of consents and, under agent-id, every page of inheritance", async () => {
    const { directory, sent } = fakeGraph(fullTenant(BLUEPRINT));
    const observed = unwrap(await directory.observe(agentIdTarget));
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET ${appUrl(BLUEPRINT)}`,
      `GET ${spUrl(BLUEPRINT)}`,
      `GET ${resourceUrl(ENTRA_RESOURCE_APPS.graph)}`,
      `GET ${resourceUrl(ENTRA_RESOURCE_APPS.dynamics)}`,
      `GET ${grantsUrl(AUD_SP)}`,
      `GET ${V1}/grants-page-2`,
      `GET ${inheritableUrl(APP_OBJ)}`,
      `GET ${BETA}/inheritable-page-2`,
    ]);
    expect<unknown>(observed.application).toEqual({
      objectId: APP_OBJ,
      identifierUris: [`api://${BLUEPRINT}`],
      accessTokenVersion: 2,
      scopes: [
        { id: S1, value: "access_agent", adminOnly: true, enabled: true },
        { id: S2, value: "other", adminOnly: false, enabled: false },
      ],
      // A client id in lowercase, as every Entra GUID is compared; a scope under either property name.
      preAuthorized: [
        { appId: CLIENT_A, permissionIds: [S1] },
        { appId: CLIENT_B, permissionIds: [S2] },
      ],
      requiredAccess: APPLICATION.requiredResourceAccess,
    });
    expect<unknown>(observed.principal).toBe(AUD_SP);
    expect<unknown>(observed.resources.get("graph")).toEqual({ principalId: GRAPH_SP, published: new Map([["Mail.Send", P_MAIL], ["offline_access", P_OFF]]) });
    expect<unknown>(observed.consents).toEqual(
      new Map([
        ["graph", { id: "g-graph", scopes: ["offline_access", "Mail.Send"] }],
        ["dynamics", { id: "g-dv", scopes: ["user_impersonation"] }],
      ]),
    );
    expect<unknown>(observed.userConsents).toEqual([{ id: "g-user", scopes: ["Mail.ReadWrite"], resource: "graph" }]);
    expect(observed.inheritable).toEqual(
      new Map([
        ["graph", { kind: "enumerated", scopes: ["Mail.Send", "offline_access"] }],
        ["dynamics", { kind: "other", type: "#microsoft.graph.allAllowedScopes" }],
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
    expect(observed.userConsents).toEqual([]);
    expect(sent.some((s) => s.url.includes("oauth2PermissionGrants") || s.url.includes("inheritablePermissions"))).toBe(false);
  });

  test("an error status is refused with Graph's code and message, naming the operation, never the token", async () => {
    expect(
      await failureOf({
        [`GET ${appUrl(BLUEPRINT)}`]: { status: 403, body: { error: { code: "Authorization_RequestDenied", message: "Insufficient privileges" } } },
      }),
    ).toEqual({
      kind: "refused",
      operation: "read the audience application",
      request: "read",
      status: 403,
      code: "Authorization_RequestDenied",
      message: "Insufficient privileges",
    });
  });

  test("an error status without Graph's error body is refused with no code or message", async () => {
    expect(await failureOf({ [`GET ${appUrl(BLUEPRINT)}`]: { status: 503 } })).toEqual({
      kind: "refused",
      operation: "read the audience application",
      request: "read",
      status: 503,
      code: undefined,
      message: undefined,
    });
  });

  test("a 2xx body that is not the expected shape is unreadable, naming the field", async () => {
    const fault = await failureOf({ [`GET ${appUrl(BLUEPRINT)}`]: { status: 200, body: { ...APPLICATION, identifierUris: "not-a-list" } } });
    expect(fault).toMatchObject({ kind: "unreadable", operation: "read the audience application" });
    expect(fault.kind === "unreadable" && fault.why).toContain("identifierUris");
  });

  test("a collection the read selects and Graph leaves out is unreadable, never read as empty (writing it back would drop it)", async () => {
    const { oauth2PermissionScopes: _dropped, ...api } = APPLICATION.api;
    const fault = await failureOf({ [`GET ${appUrl(BLUEPRINT)}`]: { status: 200, body: { ...APPLICATION, api } } });
    expect(fault.kind === "unreadable" && fault.why).toContain("api.oauth2PermissionScopes");
  });

  test("an id not in Graph's form is unreadable, so it never reaches a URL", async () => {
    const fault = await failureOf({ ...fullTenant(BLUEPRINT), [`GET ${spUrl(BLUEPRINT)}`]: { status: 200, body: { id: "../../me" } } });
    expect(fault).toMatchObject({ kind: "unreadable", operation: "read the audience service principal" });
    const grantId = await failureOf({
      ...fullTenant(BLUEPRINT),
      [`GET ${grantsUrl(AUD_SP)}`]: { status: 200, body: { value: [{ id: "a/b", consentType: "AllPrincipals", resourceId: GRAPH_SP, scope: "Mail.Send" }] } },
    });
    expect(grantId).toMatchObject({ kind: "unreadable", operation: "read the delegated permission grants" });
  });

  test("a next page off the Graph origin is not followed: unreadable, and the token is never sent there", async () => {
    const tenant = fullTenant(BLUEPRINT);
    const grants = tenant[`GET ${grantsUrl(AUD_SP)}`]!;
    const routes = { ...tenant, [`GET ${grantsUrl(AUD_SP)}`]: { ...grants, body: { ...(grants.body as object), "@odata.nextLink": "https://evil.example/steal" } } };
    const { directory, sent } = fakeGraph(routes);
    const observed = await directory.observe(agentIdTarget);
    expect(observed).toEqual({ ok: false, error: { kind: "unreadable", operation: "read the delegated permission grants", why: "the next page is not on the Graph origin" } });
    expect(sent.some((s) => !s.url.startsWith(ORIGIN))).toBe(false);
  });

  test("a transport fault is unreachable, naming the operation", async () => {
    expect(
      await failureOf({
        [`GET ${appUrl(BLUEPRINT)}`]: () => {
          throw new Error("socket hang up");
        },
      }),
    ).toEqual({ kind: "unreachable", operation: "read the audience application", request: "read", why: "socket hang up" });
  });

  test("a body cut short (a timeout or a reset while it streams) is unreachable, not thrown", async () => {
    expect(await failureOf({ [`GET ${appUrl(BLUEPRINT)}`]: { status: 200, bodyFails: "The operation timed out." } })).toEqual({
      kind: "unreachable",
      operation: "read the audience application",
      request: "read",
      why: "The operation timed out.",
    });
  });
});

describe("apply: a change to a collection reads the application just before, then writes back only what it changes", () => {
  const read = `GET ${objUrl(APP_OBJ)}?$select=id,identifierUris,api,requiredResourceAccess`;
  const patch = `PATCH ${objUrl(APP_OBJ)}`;
  const CLIENT_C = "d0000000-0000-4000-8000-00000000000c";
  const R_ROLE = "c0000000-0000-4000-8000-0000000000aa";
  /** What Entra holds at the write: since the plan, another admin pre-authorized CLIENT_C for the other scope. */
  const held = {
    ...APPLICATION,
    identifierUris: ["https://kept.example"],
    api: {
      ...APPLICATION.api,
      preAuthorizedApplications: [...APPLICATION.api.preAuthorizedApplications, { appId: CLIENT_C, permissionIds: [S2] }],
    },
    requiredResourceAccess: [
      { resourceAppId: UNMANAGED_APP, resourceAccess: [{ id: P_MAIL, type: "Scope" }] },
      { resourceAppId: ENTRA_RESOURCE_APPS.graph, resourceAccess: [{ id: P_MAIL, type: "Scope" }, { id: R_ROLE, type: "Role" }] },
    ],
  };
  const tenant = { [read]: { status: 200, body: held }, [patch]: { status: 204 } };
  const configure = (fixes: Extract<OnboardingChange, { kind: "configure-audience" }>["fixes"], id: string): OnboardingChange => ({
    kind: "configure-audience",
    application: applicationObjectId(APP_OBJ),
    identifierUri: `api://${BLUEPRINT}`,
    scope: { id: permissionId(id), value: "access_agent" },
    fixes,
  });
  const CONSENT_TEXT = "Lets the agent fugue-agent-mail act on behalf of the signed-in user, with that user's own rights.";

  test("configure-audience: a new scope is added beside the others, admin consent only and enabled, with the URI and v2 tokens", async () => {
    const { directory, sent } = fakeGraph(tenant);
    const NEW = "b0000000-0000-4000-8000-0000000000ee";
    unwrap(await directory.apply(agentIdTarget, configure(["identifier-uri", "token-version", "scope-created"], NEW)));
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([read, patch]);
    expect(sent[1]?.body).toEqual({
      identifierUris: ["https://kept.example", `api://${BLUEPRINT}`],
      api: {
        requestedAccessTokenVersion: 2,
        oauth2PermissionScopes: [
          SCOPE_1,
          SCOPE_2,
          {
            adminConsentDisplayName: "Let fugue-agent-mail act for the signed-in user",
            adminConsentDescription: CONSENT_TEXT,
            id: NEW,
            value: "access_agent",
            type: "Admin",
            isEnabled: true,
          },
        ],
      },
    });
  });

  test("configure-audience: an existing scope is set admin only and enabled over its own properties (a consent text it lacks filled in, as Entra requires)", async () => {
    const { directory, sent } = fakeGraph(tenant);
    unwrap(await directory.apply(agentIdTarget, configure(["scope-admin-only", "scope-enabled"], S2)));
    expect(sent[1]?.body).toEqual({
      api: {
        oauth2PermissionScopes: [
          SCOPE_1,
          {
            adminConsentDisplayName: "Let fugue-agent-mail act for the signed-in user",
            adminConsentDescription: CONSENT_TEXT,
            ...SCOPE_2,
            value: "access_agent",
            type: "Admin",
            isEnabled: true,
          },
        ],
      },
    });
  });

  test("configure-audience: only the identifier URI is one property written, the scopes untouched", async () => {
    const { directory, sent } = fakeGraph(tenant);
    unwrap(await directory.apply(agentIdTarget, configure(["identifier-uri"], S1)));
    expect(sent[1]?.body).toEqual({ identifierUris: ["https://kept.example", `api://${BLUEPRINT}`] });
  });

  test("a change Entra already holds by the write (the URI added since the plan) sends nothing", async () => {
    const { directory, sent } = fakeGraph({ ...tenant, [read]: { status: 200, body: { ...held, identifierUris: [`API://${BLUEPRINT}`] } } });
    unwrap(await directory.apply(agentIdTarget, configure(["identifier-uri"], S1)));
    expect(sent.map((s) => s.method)).toEqual(["GET"]);
  });

  test("disable-scope: the managed scope disabled, every other property and scope as read; a scope gone is not written", async () => {
    const disable: OnboardingChange = { kind: "disable-scope", application: applicationObjectId(APP_OBJ), scope: { id: permissionId(S1), value: "access_agent" } };
    const { directory, sent } = fakeGraph(tenant);
    unwrap(await directory.apply(agentIdTarget, disable));
    expect(sent[1]?.body).toEqual({ api: { oauth2PermissionScopes: [{ ...SCOPE_1, isEnabled: false }, SCOPE_2] } });
    const gone = fakeGraph({ ...tenant, [read]: { status: 200, body: { ...held, api: { ...held.api, oauth2PermissionScopes: [SCOPE_2] } } } });
    unwrap(await gone.directory.apply(agentIdTarget, disable));
    expect(gone.sent.map((s) => s.method)).toEqual(["GET"]);
  });

  test("pre-authorize: exactly the change's clients hold its scope; an entry for another scope, written since the plan, is kept", async () => {
    const { directory, sent } = fakeGraph(tenant);
    const change: OnboardingChange = {
      kind: "pre-authorize",
      application: applicationObjectId(APP_OBJ),
      scopeId: permissionId(S1),
      clients: [clientId(CLIENT_B)],
      added: [clientId(CLIENT_B)],
      removed: [clientId(CLIENT_A)],
    };
    unwrap(await directory.apply(agentIdTarget, change));
    // CLIENT_A held only S1, so its entry goes; CLIENT_B gains S1 beside S2 (read from delegatedPermissionIds); CLIENT_C is kept.
    expect(sent[1]?.body).toEqual({
      api: {
        preAuthorizedApplications: [
          { appId: CLIENT_B, permissionIds: [S1, S2] },
          { appId: CLIENT_C, permissionIds: [S2] },
        ],
      },
    });
  });

  test("declare-required-access: each managed resource's Scope entries exactly as given, its Role entries and every other resource kept", async () => {
    const { directory, sent } = fakeGraph(tenant);
    const change: OnboardingChange = {
      kind: "declare-required-access",
      application: applicationObjectId(APP_OBJ),
      delegated: { graph: [permissionId(P_OFF)], dynamics: [permissionId(P_IMP)] },
      resources: ["graph", "dynamics"],
    };
    unwrap(await directory.apply(agentIdTarget, change));
    expect(sent[1]?.body).toEqual({
      requiredResourceAccess: [
        { resourceAppId: UNMANAGED_APP, resourceAccess: [{ id: P_MAIL, type: "Scope" }] },
        { resourceAppId: ENTRA_RESOURCE_APPS.graph, resourceAccess: [{ id: R_ROLE, type: "Role" }, { id: P_OFF, type: "Scope" }] },
        { resourceAppId: ENTRA_RESOURCE_APPS.dynamics, resourceAccess: [{ id: P_IMP, type: "Scope" }] },
      ],
    });
  });

  test("a read that fails writes nothing, and its fault names the read: nothing was sent that may have landed", async () => {
    const { directory, sent } = fakeGraph({ [read]: { status: 503 } });
    const written = await directory.apply(agentIdTarget, configure(["token-version"], S1));
    expect(written).toMatchObject({ ok: false, error: { kind: "refused", operation: "expose the delegated scope", request: "read", status: 503 } });
    expect(sent).toHaveLength(1);
  });

  test("a refused write names the write", async () => {
    const { directory } = fakeGraph({ [read]: { status: 200, body: held }, [patch]: { status: 502 } });
    const written = await directory.apply(agentIdTarget, configure(["token-version"], S1));
    expect(written).toMatchObject({ ok: false, error: { kind: "refused", request: "write", status: 502 } });
  });
});

describe("apply: every consent and inheritance change is one Graph request", () => {
  const obj = applicationObjectId(APP_OBJ);
  const cases: readonly (readonly [OnboardingChange, string, string, unknown])[] = [
    [
      { kind: "grant-consent", resource: "graph", principal: servicePrincipalId(AUD_SP), resourcePrincipal: servicePrincipalId(GRAPH_SP), scopes: ["Mail.Send", "offline_access"] },
      "POST",
      `${V1}/oauth2PermissionGrants`,
      { clientId: AUD_SP, consentType: "AllPrincipals", resourceId: GRAPH_SP, scope: "Mail.Send offline_access" },
    ],
    [
      { kind: "set-consent", resource: "graph", consent: consentId("g1"), scopes: ["Mail.Send"], added: [], removed: ["Mail.ReadWrite"] },
      "PATCH",
      `${V1}/oauth2PermissionGrants/g1`,
      { scope: "Mail.Send" },
    ],
    [
      { kind: "revoke-consent", resource: "dynamics", consent: consentId("g2"), grantedTo: "all-users", removed: ["user_impersonation"] },
      "DELETE",
      `${V1}/oauth2PermissionGrants/g2`,
      undefined,
    ],
    [
      { kind: "revoke-consent", resource: "graph", consent: consentId("g-user"), grantedTo: "one-user", removed: ["Mail.ReadWrite"] },
      "DELETE",
      `${V1}/oauth2PermissionGrants/g-user`,
      undefined,
    ],
    [
      { kind: "declare-inheritable", application: obj, resource: "graph", scopes: ["Mail.Send"], exists: false },
      "POST",
      inheritableUrl(APP_OBJ),
      { resourceAppId: ENTRA_RESOURCE_APPS.graph, inheritableScopes: { "@odata.type": "microsoft.graph.enumeratedScopes", scopes: ["Mail.Send"] } },
    ],
    [
      { kind: "declare-inheritable", application: obj, resource: "dynamics", scopes: ["user_impersonation"], exists: true },
      "PATCH",
      `${inheritableUrl(APP_OBJ)}/${ENTRA_RESOURCE_APPS.dynamics}`,
      { inheritableScopes: { "@odata.type": "microsoft.graph.enumeratedScopes", scopes: ["user_impersonation"] } },
    ],
    [{ kind: "withdraw-inheritable", application: obj, resource: "graph" }, "DELETE", `${inheritableUrl(APP_OBJ)}/${ENTRA_RESOURCE_APPS.graph}`, undefined],
  ];

  for (const [change, method, url, body] of cases) {
    const label = change.kind === "declare-inheritable" ? (change.exists ? " (existing)" : " (new)") : change.kind === "revoke-consent" ? ` (${change.grantedTo})` : "";
    test(`${change.kind}${label}: ${method}`, async () => {
      const { directory, sent } = fakeGraph({ [`${method} ${url}`]: { status: method === "POST" ? 201 : 204 } });
      expect(await directory.apply(agentIdTarget, change)).toEqual({ ok: true, value: undefined });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ method, url, body });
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
    const change: OnboardingChange = {
      kind: "grant-consent",
      resource: "graph",
      principal: servicePrincipalId(AUD_SP),
      resourcePrincipal: servicePrincipalId(GRAPH_SP),
      scopes: ["Mail.Send"],
    };
    const written = await directory.apply(agentIdTarget, change);
    expect(written).toEqual({
      ok: false,
      error: { kind: "refused", operation: "grant consent on graph", request: "write", status: 409, code: "Request_MultipleObjectsWithSameKeyValue", message: "exists" },
    });
    expect(JSON.stringify(written)).not.toContain(TOKEN);
  });

  test("a write whose answer is cut short is unreachable (it may have landed), not thrown", async () => {
    const { directory } = fakeGraph({ [`DELETE ${V1}/oauth2PermissionGrants/g2`]: { status: 204, bodyFails: "connection reset" } });
    const change: OnboardingChange = { kind: "revoke-consent", resource: "dynamics", consent: consentId("g2"), grantedTo: "all-users", removed: [] };
    expect(await directory.apply(agentIdTarget, change)).toEqual({
      ok: false,
      error: { kind: "unreachable", operation: "revoke consent on dynamics", request: "write", why: "connection reset" },
    });
  });
});
