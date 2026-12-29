/**
 * Tests for entra-token-endpoint.ts: the shared Entra v2.0 token-endpoint
 * module both identity-model adapters request through (AD-3, AD-6, AD-8).
 *
 * - the form bodies: client_credentials (to a resource, `.default`, and the
 *   agent-id blueprint exchange with fmi_path), on-behalf-of with
 *   offline_access, and refresh; the delegated grants ask for exactly their
 *   request's permissions at its audience, never `.default` (ADR-0106); every client authenticates with a jwt-bearer client_assertion, and
 *   no body ever carries a client secret or certificate (FR-012)
 * - the client_assertion is the agent's own realm assertion or its T1, never
 *   the user's token, which rides only as the on-behalf-of `assertion` (FR-002)
 * - the endpoint URL is the configured tenant's; a tenant that is no GUID is
 *   refused with zero egress
 * - every non-2xx answer, timeout and network failure is handed to
 *   classifyTokenEndpointError, which decides the fault (AS-005, FR-015)
 * - a 2xx on-behalf-of answer without refresh_token is unconfigured{offline_access,
 *   rejected} (D8 a); a refresh_token in a 2xx refresh or client_credentials
 *   answer is never read (D1)
 * - a body that is no JSON object, on any status, is classified, never a rejection
 * - no credential material in a credential's renderings or in any fault (FR-022)
 * - an error body's `claims` reaches the classifier only as a parsed claims
 *   challenge (ADR-0111): text the parser refuses, a non-string, or an
 *   oversized value is dropped, and no other body text rides along; a value
 *   present but refused is warned once naming the grant, the status and its
 *   length, never its text (INV-3), and a valid or absent one logs nothing about
 *   claims
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type {
  AcquiredCredential,
  AppAcquisitionFault,
  DelegatedGrantFault,
  OAuthErrorCode,
  ResourceAudience,
  TokenEndpointFailure,
} from "../../domain/capability-authority-contract.js";
import { CA_CLAIMS, CA_CLAIMS_TEXT, claimsChallengeArb, nonChallengeArb } from "../../domain/__tests__/fixtures/claims-challenge.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type { EntraClientId, EntraTenantId, TokenEndpointTransport } from "../../domain/run-authority-contract.js";
import { classifyTokenEndpointError } from "../../domain/token-endpoint-error.js";
import {
  delegatedScopeOf,
  requestClientCredentials,
  requestOnBehalfOf,
  requestRefresh,
  type EntraClient,
  type EntraTokenEndpoint,
} from "../entra-token-endpoint.js";
import {
  AGENT_IDENTITY,
  APP_CLIENT,
  GRANT_NAMES,
  GRANTS,
  REFRESH_TOKEN,
  TENANT,
  USER,
  USER_TOKEN,
  type GrantName,
} from "./fixtures/entra-grants.js";
import { collectLogs } from "./fixtures/log-capture.js";
import {
  hanging,
  lawlessTransport,
  liveSignal,
  rejecting,
  scriptedTransport,
  type EndpointAnswer,
  type Posted,
} from "./fixtures/scripted-transport.js";
import { DELEGATED_GRAPH, DELEGATED_GRAPH_SCOPE, GRAPH, permissionsOf, REALM_ASSERTION, REALM_JWT } from "./fixtures/token-request.js";

/** The endpoint over a transport, its diagnostics discarded: entra-token-endpoint.diagnostics.test.ts asserts those. */
const over = (http: TokenEndpointTransport): EntraTokenEndpoint => ({ http, logger: collectLogs().logger });

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The tenant, the agent identity, its realm-assertion client (APP_CLIENT), the
// user's grant and the three-grant table come from fixtures/entra-grants.ts.
// The configuration parser that mints the blueprint's brand is not this
// module's; the cast stands in for its already-validated output.
const BLUEPRINT = "1a2b3c4d-0000-4000-8000-000000000001" as EntraClientId;
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const JWT_BEARER_CLIENT_ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const ACCESS_TOKEN = "access-token-sentinel-91aa";
const ROTATED_REFRESH = "rotated-refresh-sentinel-d2c4";
const T1_TOKEN = "t1-token-sentinel-58fe";
const DESCRIPTION_SENTINEL = "description-sentinel-a1b2";

const issued = (json: Record<string, unknown>): EndpointAnswer => ({ status: 200, json });
const ACCESS_BODY = { token_type: "Bearer", access_token: ACCESS_TOKEN, expires_in: 3599 };

const formOf = (calls: readonly Posted[], index = 0): Readonly<Record<string, string>> => {
  const call = calls[index];
  if (call === undefined) throw new Error(`expected a request at ${index}`);
  return call.form;
};

/** T1 as production obtains it: the blueprint exchange's credential. */
const obtainT1 = async (): Promise<AcquiredCredential> => {
  const { http } = scriptedTransport(issued({ access_token: T1_TOKEN, expires_in: 3600 }));
  const t1 = await requestClientCredentials(
    over(http),
    { kind: "blueprint-exchange", tenant: TENANT, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
    liveSignal(),
  );
  if (!t1.ok) throw new Error(`fixture: expected T1, got ${JSON.stringify(t1.error)}`);
  return t1.value;
};

const expectCredential = (credential: AcquiredCredential, token: string, expiresInSec: number): void => {
  expect(revealSecret(credential.accessToken)).toBe(token);
  expect<number>(credential.expiresInSec).toBe(expiresInSec);
  expect(Object.keys(credential).sort()).toEqual(["accessToken", "expiresInSec"]);
};

/** No credential or response text in any rendering of a value (FR-022). */
const expectNoMaterial = (value: unknown, ...sentinels: readonly string[]): void => {
  for (const rendering of [JSON.stringify(value), String(value), Bun.inspect(value)]) {
    for (const sentinel of sentinels) expect(rendering).not.toContain(sentinel);
  }
};

/**
 * The classifier's answer for an Entra failure on `grant`: the oracle every failed request must agree with.
 * The two arms read alike but are not one: ClassifyTokenEndpointErrorFn is overloaded per grant, and
 * overload resolution takes no union, so narrowing `grant` is what selects each overload.
 */
const classified = (grant: GrantName, failure: TokenEndpointFailure): AppAcquisitionFault | DelegatedGrantFault =>
  grant === "client_credentials"
    ? classifyTokenEndpointError({ hop: "entra", grant, failure })
    : classifyTokenEndpointError({ hop: "entra", grant, failure });

const OAUTH_ERRORS: readonly OAuthErrorCode[] = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_resource",
  "access_denied",
  "interaction_required",
  "consent_required",
  "login_required",
  "temporarily_unavailable",
  "server_error",
];

// ── Form bodies ──────────────────────────────────────────────────────────────

describe("form bodies", () => {
  test("client_credentials to a resource: the agent's app with its realm assertion, scope <resource>/.default", async () => {
    const { http, calls } = scriptedTransport(issued(ACCESS_BODY));
    await GRANTS.client_credentials(over(http), liveSignal());
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls())).toEqual({
      grant_type: "client_credentials",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      scope: "https://graph.microsoft.com/.default",
    });
  });

  test("the blueprint exchange: client_id the blueprint, the token-exchange scope, fmi_path the agent identity", async () => {
    const { http, calls } = scriptedTransport(issued({ access_token: T1_TOKEN, expires_in: 3600 }));
    const t1 = await requestClientCredentials(
      over(http),
      { kind: "blueprint-exchange", tenant: TENANT, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
      liveSignal(),
    );
    expect(calls()[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls())).toEqual({
      grant_type: "client_credentials",
      client_id: BLUEPRINT,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      scope: "api://AzureADTokenExchange/.default",
      fmi_path: AGENT_IDENTITY,
    });
    if (!t1.ok) throw new Error("expected T1");
    expectCredential(t1.value, T1_TOKEN, 3600);
  });

  test("client_credentials as the agent identity presents T1 as its client_assertion", async () => {
    const t1 = await obtainT1();
    const { http, calls } = scriptedTransport(issued(ACCESS_BODY));
    const client: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "t1", t1 } };
    const acquired = await requestClientCredentials(over(http), { kind: "resource", client, resource: GRAPH }, liveSignal());
    expect(formOf(calls()).client_assertion).toBe(T1_TOKEN);
    expect(formOf(calls()).client_id).toBe(AGENT_IDENTITY);
    expect(formOf(calls()).fmi_path).toBeUndefined();
    if (!acquired.ok) throw new Error("expected a credential");
    expectCredential(acquired.value, ACCESS_TOKEN, 3599);
  });

  test("on-behalf-of: the user's token is the assertion, the agent's own assertion authenticates, the request's permissions and offline_access requested", async () => {
    const { http, calls } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    await GRANTS["on-behalf-of"](over(http), liveSignal());
    expect(calls()[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls())).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      assertion: USER_TOKEN,
      requested_token_use: "on_behalf_of",
      scope: `${DELEGATED_GRAPH_SCOPE} offline_access`,
    });
  });

  test("on-behalf-of as the agent identity presents T1, never the user's token, as its client_assertion (FR-002)", async () => {
    const t1 = await obtainT1();
    const { http, calls } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    const client: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "t1", t1 } };
    await requestOnBehalfOf(over(http), client, USER, DELEGATED_GRAPH, liveSignal());
    expect(formOf(calls()).client_assertion).toBe(T1_TOKEN);
    expect(formOf(calls()).assertion).toBe(USER_TOKEN);
  });

  test("refresh: the stored refresh credential, the agent's own assertion, the request's permissions and nothing else", async () => {
    const { http, calls } = scriptedTransport(issued(ACCESS_BODY));
    await GRANTS.refresh(over(http), liveSignal());
    expect(calls()[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls())).toEqual({
      grant_type: "refresh_token",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      refresh_token: REFRESH_TOKEN,
      scope: DELEGATED_GRAPH_SCOPE,
    });
  });

  test("FR-012: no request of any grant carries a client secret or a certificate", async () => {
    const t1 = await obtainT1();
    const t1Client: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "t1", t1 } };
    const { http, calls } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    for (const grant of GRANT_NAMES) await GRANTS[grant](over(http), liveSignal());
    await requestClientCredentials(over(http), { kind: "resource", client: t1Client, resource: GRAPH }, liveSignal());
    await requestOnBehalfOf(over(http), t1Client, USER, DELEGATED_GRAPH, liveSignal());
    await requestRefresh(over(http), t1Client, redactSecret(REFRESH_TOKEN), DELEGATED_GRAPH, liveSignal());
    await requestClientCredentials(
      over(http),
      { kind: "blueprint-exchange", tenant: TENANT, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
      liveSignal(),
    );
    expect(calls()).toHaveLength(7);
    for (const { form } of calls()) {
      expect(Object.keys(form).filter((key) => /secret|certificate|x5t|x5c|password/i.test(key))).toEqual([]);
      expect(form.client_assertion_type).toBe(JWT_BEARER_CLIENT_ASSERTION);
      expect([REALM_JWT, T1_TOKEN]).toContain(form.client_assertion ?? "");
    }
  });
});

// ── Delegated scopes (ADR-0106) ──────────────────────────────────────────────

/** A delegated permission as Entra names one: the catalog's grammar, OpenID Connect scopes aside. */
const permissionArb = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/)
  .filter((p) => !["openid", "profile", "email", "offline_access"].includes(p.toLowerCase()));

const permissionListArb = fc
  .tuple(permissionArb, fc.array(permissionArb, { maxLength: 5 }))
  .map(([first, rest]): [string, ...string[]] => [first, ...rest]);

const scopeTokens = (scope: string): string[] => scope.split(" ");

describe("delegated scopes (ADR-0106)", () => {
  test("delegatedScopeOf: every token is a requested permission at the audience, every requested permission appears once, never .default", async () => {
    await fc.assert(
      fc.property(permissionListArb, ([first, ...rest]) => {
        const scope = delegatedScopeOf({ audience: GRAPH, permissions: permissionsOf(first, ...rest) });
        const tokens = scopeTokens(scope);
        const requested = new Set([first, ...rest]);
        for (const token of tokens) {
          expect(token.startsWith(`${GRAPH}/`)).toBe(true);
          expect(requested.has(token.slice(GRAPH.length + 1))).toBe(true);
        }
        expect(new Set(tokens).size).toBe(tokens.length);
        expect(tokens).toHaveLength(requested.size);
        expect(scope).not.toContain(".default");
      }),
    );
  });

  test("delegatedScopeOf: the order and repeats the permissions were named with do not change the scope", async () => {
    // The same names, each twice, in an arbitrary order.
    const renamedArb = permissionListArb.chain((named) =>
      fc.tuple(fc.constant(named), fc.shuffledSubarray([...named, ...named], { minLength: named.length * 2 })),
    );
    await fc.assert(
      fc.property(renamedArb, ([[first, ...rest], [head, ...tail]]) => {
        if (first === undefined || head === undefined) throw new Error("unreachable: both lists are non-empty");
        expect(delegatedScopeOf({ audience: GRAPH, permissions: permissionsOf(head, ...tail) })).toBe(
          delegatedScopeOf({ audience: GRAPH, permissions: permissionsOf(first, ...rest) }),
        );
      }),
    );
  });

  test("on-behalf-of adds offline_access exactly once; refresh never asks for it", async () => {
    await fc.assert(
      fc.property(permissionListArb, async ([first, ...rest]) => {
        const delegated = { audience: GRAPH, permissions: permissionsOf(first, ...rest) };
        const { http, calls } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }), issued(ACCESS_BODY));
        await requestOnBehalfOf(over(http), APP_CLIENT, USER, delegated, liveSignal());
        await requestRefresh(over(http), APP_CLIENT, redactSecret(REFRESH_TOKEN), delegated, liveSignal());
        const [obo, refresh] = calls().map(({ form }) => form.scope ?? "");
        expect(scopeTokens(obo ?? "").filter((t) => t === "offline_access")).toHaveLength(1);
        expect(obo).toBe(`${delegatedScopeOf(delegated)} offline_access`);
        expect(refresh).toBe(delegatedScopeOf(delegated));
      }),
      { numRuns: 25 },
    );
  });

  test("each grant asks the audience of its own request: a Dataverse request names no Graph permission", async () => {
    const { http, calls } = scriptedTransport(issued(ACCESS_BODY));
    const dataverse = { audience: "https://org.crm.dynamics.com" as ResourceAudience, permissions: permissionsOf("user_impersonation") };
    await requestRefresh(over(http), APP_CLIENT, redactSecret(REFRESH_TOKEN), dataverse, liveSignal());
    expect(formOf(calls()).scope).toBe("https://org.crm.dynamics.com/user_impersonation");
  });
});

// ── The endpoint URL ─────────────────────────────────────────────────────────

describe("the tenant's endpoint", () => {
  test.each(["", "contoso.onmicrosoft.com", "common", `${TENANT}/../evil`, `${TENANT}?x=1`, "not-a-guid"])(
    "a tenant that is no GUID (%p) is refused unconfigured{ENTRA_TENANT_ID, rejected} for every grant, with zero egress",
    async (tenant) => {
      const client: EntraClient = { ...APP_CLIENT, tenant: tenant as EntraTenantId };
      const { http, calls } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
      const results = [
        await requestClientCredentials(over(http), { kind: "resource", client, resource: GRAPH }, liveSignal()),
        await requestClientCredentials(
          over(http),
          { kind: "blueprint-exchange", tenant: tenant as EntraTenantId, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
          liveSignal(),
        ),
        await requestOnBehalfOf(over(http), client, USER, DELEGATED_GRAPH, liveSignal()),
        await requestRefresh(over(http), client, redactSecret(REFRESH_TOKEN), DELEGATED_GRAPH, liveSignal()),
      ];
      for (const result of results) {
        expect(result).toEqual({ ok: false, error: { kind: "unconfigured", why: "rejected", keys: ["ENTRA_TENANT_ID"] } });
      }
      expect(calls()).toHaveLength(0);
    },
  );

  test("an upper-case GUID tenant is accepted, the URL carrying its lowercase spelling", async () => {
    const upper = TENANT.toUpperCase() as EntraTenantId;
    const { http, calls } = scriptedTransport(issued(ACCESS_BODY));
    const acquired = await requestClientCredentials(
      over(http),
      { kind: "resource", client: { ...APP_CLIENT, tenant: upper }, resource: GRAPH },
      liveSignal(),
    );
    expect(acquired.ok).toBe(true);
    expect(calls()[0]?.url).toBe(TOKEN_URL);
  });
});

// ── 2xx answers ──────────────────────────────────────────────────────────────

describe("2xx answers", () => {
  test("client_credentials yields the credential, its token redacted under every rendering", async () => {
    const { http } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: ROTATED_REFRESH }));
    const acquired = await GRANTS.client_credentials(over(http), liveSignal());
    if (!acquired.ok) throw new Error(`expected a credential, got ${JSON.stringify(acquired.error)}`);
    expectCredential(acquired.value, ACCESS_TOKEN, 3599);
    expectNoMaterial(acquired, ACCESS_TOKEN, ROTATED_REFRESH, REALM_JWT);
  });

  test("every 2xx status is an issued answer", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 200, max: 299 }), fc.constantFrom(...GRANT_NAMES), async (status, grant) => {
        const { http } = scriptedTransport({ status, json: { ...ACCESS_BODY, refresh_token: REFRESH_TOKEN } });
        const result = await GRANTS[grant](over(http), liveSignal());
        expect(result.ok).toBe(true);
      }),
    );
  });

  test("on-behalf-of yields the access credential and the refresh credential, both redacted", async () => {
    const { http } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    const established = await GRANTS["on-behalf-of"](over(http), liveSignal());
    if (!established.ok) throw new Error(`expected establishment, got ${JSON.stringify(established.error)}`);
    expectCredential(established.value.access, ACCESS_TOKEN, 3599);
    expect(revealSecret(established.value.refresh)).toBe(REFRESH_TOKEN);
    expect(Object.keys(established.value).sort()).toEqual(["access", "refresh"]);
    expectNoMaterial(established, ACCESS_TOKEN, REFRESH_TOKEN, USER_TOKEN, REALM_JWT);
  });

  test.each([
    ["absent", {}],
    ["empty", { refresh_token: "" }],
    ["not a string", { refresh_token: 42 }],
  ])("D8 a: an on-behalf-of 2xx whose refresh_token is %s is unconfigured{offline_access, rejected}", async (_, extra) => {
    const { http } = scriptedTransport(issued({ ...ACCESS_BODY, ...extra }));
    const established = await GRANTS["on-behalf-of"](over(http), liveSignal());
    expect(established).toEqual({ ok: false, error: { kind: "unconfigured", why: "rejected", keys: ["offline_access"] } });
    expectNoMaterial(established, ACCESS_TOKEN);
  });

  test("D1: a refresh_token in a 2xx refresh answer never reaches the result", async () => {
    const { http } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: ROTATED_REFRESH }));
    const redeemed = await GRANTS.refresh(over(http), liveSignal());
    if (!redeemed.ok) throw new Error(`expected a credential, got ${JSON.stringify(redeemed.error)}`);
    expectCredential(redeemed.value, ACCESS_TOKEN, 3599);
    expectNoMaterial(redeemed, ROTATED_REFRESH, REFRESH_TOKEN, ACCESS_TOKEN);
  });

  test("a refresh 2xx without a refresh_token is still a credential", async () => {
    const { http } = scriptedTransport(issued(ACCESS_BODY));
    const redeemed = await GRANTS.refresh(over(http), liveSignal());
    expect(redeemed.ok).toBe(true);
  });

  const UNREADABLE: readonly (readonly [string, Record<string, unknown>])[] = [
    ["no access_token", { expires_in: 3599, refresh_token: REFRESH_TOKEN }],
    ["an empty access_token", { access_token: "", expires_in: 3599, refresh_token: REFRESH_TOKEN }],
    ["a non-string access_token", { access_token: 7, expires_in: 3599, refresh_token: REFRESH_TOKEN }],
    ["no expires_in", { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN }],
    ["expires_in zero", { access_token: ACCESS_TOKEN, expires_in: 0, refresh_token: REFRESH_TOKEN }],
    ["a negative expires_in", { access_token: ACCESS_TOKEN, expires_in: -5, refresh_token: REFRESH_TOKEN }],
    ["a fractional expires_in", { access_token: ACCESS_TOKEN, expires_in: 1.5, refresh_token: REFRESH_TOKEN }],
    ["a string expires_in", { access_token: ACCESS_TOKEN, expires_in: "3599", refresh_token: REFRESH_TOKEN }],
    ["an unsafe expires_in", { access_token: ACCESS_TOKEN, expires_in: 2 ** 60, refresh_token: REFRESH_TOKEN }],
    ["an empty body", {}],
  ];

  for (const grant of GRANT_NAMES) {
    test.each(UNREADABLE)(`a ${grant} 2xx with %s is no answer: the classifier's network fault`, async (_, json) => {
      const { http } = scriptedTransport(issued(json));
      const result = await GRANTS[grant](over(http), liveSignal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "network" } } });
      expectNoMaterial(result, ACCESS_TOKEN, REFRESH_TOKEN);
    });
  }
});

// ── Non-2xx answers: the classifier decides ──────────────────────────────────

const nonSuccessStatus = fc.oneof(fc.integer({ min: 100, max: 199 }), fc.integer({ min: 300, max: 599 }));
const errorField = fc.oneof(
  fc.constantFrom<unknown>(...OAUTH_ERRORS),
  fc.string(),
  fc.constant(undefined),
  fc.integer(),
  fc.constant(null),
);
const errorCodesField = fc.oneof(
  fc.array(fc.oneof(fc.constantFrom(70021, 700211, 700212, 700213, 65001, 82014, 50013), fc.integer(), fc.double()), {
    maxLength: 4,
  }),
  fc.array(fc.oneof(fc.string(), fc.integer(), fc.constant(null)), { maxLength: 4 }),
  fc.constant(undefined),
  fc.string(),
  fc.integer(),
);

/** What the classifier is handed for an error body: the closed error code and the numeric AADSTS entries, never text. */
const expectedFailure = (status: number, error: unknown, errorCodes: unknown): TokenEndpointFailure => {
  const code = OAUTH_ERRORS.find((known) => known === error);
  const codes = Array.isArray(errorCodes) ? errorCodes.filter((entry): entry is number => typeof entry === "number") : [];
  return code === undefined ? { kind: "status", status, errorCodes: codes } : { kind: "status", status, error: code, errorCodes: codes };
};

describe("non-2xx answers", () => {
  test("every non-2xx answer of every grant is the classifier's fault for its status, error and AADSTS codes", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...GRANT_NAMES),
        nonSuccessStatus,
        errorField,
        errorCodesField,
        async (grant, status, error, errorCodes) => {
          const json: Record<string, unknown> = {
            error,
            error_codes: errorCodes,
            error_description: `AADSTS70021: ${DESCRIPTION_SENTINEL} ${USER_TOKEN}`,
            access_token: ACCESS_TOKEN,
            expires_in: 3599,
            refresh_token: REFRESH_TOKEN,
          };
          const { http, calls } = scriptedTransport({ status, json });
          const result = await GRANTS[grant](over(http), liveSignal());
          expect(calls()).toHaveLength(1);
          expect(result).toEqual({ ok: false, error: classified(grant, expectedFailure(status, error, errorCodes)) });
          expectNoMaterial(result, DESCRIPTION_SENTINEL, USER_TOKEN, ACCESS_TOKEN, REFRESH_TOKEN, REALM_JWT);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("AS-005: a federation mismatch is federation-rejected naming the part, distinct from a transient failure", async () => {
    const cases = [
      [700211, "issuer"],
      [700212, "audience"],
      [700213, "subject"],
      [70021, "unknown"],
    ] as const;
    for (const grant of GRANT_NAMES) {
      for (const [aadsts, reason] of cases) {
        const { http } = scriptedTransport({
          status: 400,
          json: { error: "invalid_client", error_codes: [aadsts], error_description: DESCRIPTION_SENTINEL },
        });
        const result = await GRANTS[grant](over(http), liveSignal());
        expect<unknown>(result).toEqual({ ok: false, error: { kind: "federation-rejected", reason, aadsts } });
        expectNoMaterial(result, DESCRIPTION_SENTINEL);
      }
      const { http } = scriptedTransport({ status: 503, json: {} });
      expect<unknown>(await GRANTS[grant](over(http), liveSignal())).toEqual({
        ok: false,
        error: { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 } },
      });
    }
  });

  test("Entra's refusal of a refresh is reauthorization-required{refused}, never an app fallback", async () => {
    const { http, calls } = scriptedTransport({ status: 400, json: { error: "invalid_grant", error_codes: [70043] } });
    const redeemed = await GRANTS.refresh(over(http), liveSignal());
    expect(redeemed).toEqual({ ok: false, error: { kind: "reauthorization-required", reason: "refused" } });
    expect(calls()).toHaveLength(1);
  });

  test("D8 b: a missing delegated-permission consent on on-behalf-of or a refresh is unconfigured", async () => {
    for (const grant of ["on-behalf-of", "refresh"] as const) {
      const { http } = scriptedTransport({ status: 400, json: { error: "invalid_grant", error_codes: [65001] } });
      expect(await GRANTS[grant](over(http), liveSignal())).toEqual({
        ok: false,
        error: { kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] },
      });
    }
  });

  test("a client_credentials refusal never classifies to reauthorization-required", async () => {
    const { http } = scriptedTransport({ status: 400, json: { error: "invalid_grant" } });
    const result = await GRANTS.client_credentials(over(http), liveSignal());
    expect<unknown>(result).toEqual({ ok: false, error: classified("client_credentials", expectedFailure(400, "invalid_grant", undefined)) });
    expect(result.ok ? undefined : result.error.kind).not.toBe("reauthorization-required");
  });
});

// ── Claims challenge (ADR-0111) ──────────────────────────────────────────────

describe("an error body's claims challenge", () => {
  const STEP_UP_BODY = {
    error: "interaction_required",
    error_codes: [50076],
    error_description: `AADSTS50076: ${DESCRIPTION_SENTINEL}`,
    claims: CA_CLAIMS_TEXT,
  };

  test("Entra's step-up answer to on-behalf-of: the challenge reaches the fault as the parser writes it", async () => {
    const { http } = scriptedTransport({ status: 400, json: STEP_UP_BODY });
    const result = await GRANTS["on-behalf-of"](over(http), liveSignal());
    expect(result).toEqual({ ok: false, error: { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS } });
    expectNoMaterial(result, DESCRIPTION_SENTINEL);
  });

  test("every grant hands the classifier the parsed challenge beside the status, error and codes", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...GRANT_NAMES), nonSuccessStatus, errorField, claimsChallengeArb, async (grant, status, error, claims) => {
        const { http } = scriptedTransport({ status, json: { error, error_codes: [50076], claims } });
        const result = await GRANTS[grant](over(http), liveSignal());
        const code = OAUTH_ERRORS.find((known) => known === error);
        const failure: TokenEndpointFailure =
          code === undefined
            ? { kind: "status", status, errorCodes: [50076], claims }
            : { kind: "status", status, error: code, errorCodes: [50076], claims };
        expect(result).toEqual({ ok: false, error: classified(grant, failure) });
      }),
      { numRuns: 200 },
    );
  });

  test("text the parser refuses, a non-string or an oversized value is dropped: the fault is the one with no claims", async () => {
    const refusedClaims = fc.oneof(
      nonChallengeArb.map((text): unknown => text),
      fc.constantFrom<unknown>(null, 42, true, [CA_CLAIMS_TEXT], { access_token: { capolids: { essential: true } } }),
    );
    await fc.assert(
      fc.property(fc.constantFrom(...GRANT_NAMES), nonSuccessStatus, errorField, refusedClaims, async (grant, status, error, claims) => {
        const { http } = scriptedTransport({ status, json: { error, error_codes: [50076], claims } });
        const result = await GRANTS[grant](over(http), liveSignal());
        expect(result).toEqual({ ok: false, error: classified(grant, expectedFailure(status, error, [50076])) });
        expect(result.ok ? [] : Object.keys(result.error)).not.toContain("claims");
      }),
      { numRuns: 200 },
    );
  });

  /** A refused refresh also logs its codes (entra-token-endpoint.diagnostics.test.ts); its claims add nothing. */
  const refreshRefusal = (grant: GrantName) =>
    grant === "refresh" ? [{ level: "warn" as const, msg: "entra-refresh-refused", data: { status: 400, aadsts: [50076] } }] : [];

  test("a claims value present but refused is dropped and warned once, naming the grant, the status and its length, never its text", async () => {
    const OVERSIZED = JSON.stringify({ access_token: { capolids: { essential: true, values: [`${DESCRIPTION_SENTINEL}-${"x".repeat(2048)}`] } } });
    const NOT_JSON = `not json ${DESCRIPTION_SENTINEL}`;
    for (const grant of GRANT_NAMES) {
      for (const claims of [OVERSIZED, NOT_JSON, { text: DESCRIPTION_SENTINEL }]) {
        const { logger, logs } = collectLogs();
        const { http } = scriptedTransport({ status: 400, json: { error: "interaction_required", error_codes: [50076], claims } });
        const result = await GRANTS[grant]({ http, logger }, liveSignal());
        expect(result).toEqual({ ok: false, error: classified(grant, expectedFailure(400, "interaction_required", [50076])) });
        expect(logs).toEqual([
          { level: "warn", msg: "entra-token-claims-refused", data: typeof claims === "string" ? { grant, status: 400, length: claims.length } : { grant, status: 400 } },
          ...refreshRefusal(grant),
        ]);
        expect(JSON.stringify(logs)).not.toContain(DESCRIPTION_SENTINEL);
      }
    }
  });

  test("a valid challenge, or no claims at all, logs nothing about claims", async () => {
    for (const grant of GRANT_NAMES) {
      for (const json of [STEP_UP_BODY, { error: "interaction_required", error_codes: [50076] }]) {
        const { logger, logs } = collectLogs();
        const { http } = scriptedTransport({ status: 400, json });
        await GRANTS[grant]({ http, logger }, liveSignal());
        expect(logs).toEqual(refreshRefusal(grant));
      }
    }
  });

  test("no other body text rides with the challenge: description, tokens and unknown fields never reach the fault", async () => {
    for (const grant of ["on-behalf-of", "refresh"] as const) {
      const { http } = scriptedTransport({
        status: 400,
        json: { ...STEP_UP_BODY, suberror: DESCRIPTION_SENTINEL, access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, trace_id: USER_TOKEN },
      });
      const result = await GRANTS[grant](over(http), liveSignal());
      if (result.ok) throw new Error("expected a refusal");
      expect<unknown>(result.error).toEqual({ kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS });
      expectNoMaterial(result, DESCRIPTION_SENTINEL, ACCESS_TOKEN, REFRESH_TOKEN, USER_TOKEN);
    }
  });

  test("a 2xx answer's claims is never read", async () => {
    const { http } = scriptedTransport(issued({ ...ACCESS_BODY, claims: CA_CLAIMS_TEXT }));
    const result = await GRANTS.refresh(over(http), liveSignal());
    if (!result.ok) throw new Error(`expected a credential, got ${JSON.stringify(result.error)}`);
    expectCredential(result.value, ACCESS_TOKEN, 3599);
  });
});

// ── Transport failures ───────────────────────────────────────────────────────

describe("transport failures", () => {
  const rejectedWith = (error: unknown) => scriptedTransport(rejecting(error));

  /** A transport whose post throws before returning any promise. */
  const throwing = (error: unknown) =>
    lawlessTransport(() => {
      throw error;
    });

  for (const grant of GRANT_NAMES) {
    test(`${grant}: a transport that throws synchronously is the classifier's network fault, its text dropped`, async () => {
      const { http, calls } = throwing(new TypeError(`invalid url: ${DESCRIPTION_SENTINEL}`));
      const result = await GRANTS[grant](over(http), liveSignal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "network" } } });
      expect(calls()).toHaveLength(1);
      expectNoMaterial(result, DESCRIPTION_SENTINEL);
    });

    test(`${grant}: a synchronously thrown deadline is the classifier's timeout fault`, async () => {
      const { http } = throwing(new DOMException("The operation timed out.", "TimeoutError"));
      expect(await GRANTS[grant](over(http), liveSignal())).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
    });

    test(`${grant}: a request deadline is the classifier's timeout fault`, async () => {
      const { http, calls } = rejectedWith(new DOMException("The operation timed out.", "TimeoutError"));
      const result = await GRANTS[grant](over(http), liveSignal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } } });
      expect(calls()).toHaveLength(1);
    });

    test(`${grant}: an aborted request is the classifier's timeout fault`, async () => {
      const { http } = rejectedWith(new DOMException("aborted", "AbortError"));
      expect(await GRANTS[grant](over(http), liveSignal())).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
    });

    test(`${grant}: any other transport rejection is the classifier's network fault, its text dropped`, async () => {
      const { http, calls } = rejectedWith(new TypeError(`fetch failed: ${DESCRIPTION_SENTINEL}`));
      const result = await GRANTS[grant](over(http), liveSignal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "network" } } });
      expect(calls()).toHaveLength(1);
      expectNoMaterial(result, DESCRIPTION_SENTINEL);
    });

    test(`${grant}: an already-aborted signal is a timeout with zero egress`, async () => {
      const { http, calls } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
      const controller = new AbortController();
      controller.abort();
      const result = await GRANTS[grant](over(http), controller.signal);
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expect(calls()).toHaveLength(0);
    });

    test(`${grant}: an abort while the request is in flight settles it as a timeout`, async () => {
      const { http, calls } = scriptedTransport(hanging);
      const controller = new AbortController();
      const pending = GRANTS[grant](over(http), controller.signal);
      await Promise.resolve();
      controller.abort();
      expect(await pending).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expect(calls()).toHaveLength(1);
    });

    test(`${grant}: an answer that arrives first wins over a later abort`, async () => {
      const { http } = scriptedTransport(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
      const controller = new AbortController();
      const result = await GRANTS[grant](over(http), controller.signal);
      controller.abort();
      expect(result.ok).toBe(true);
    });

    test(`${grant}: an abort with the caller's own reason is still a timeout, the reason dropped`, async () => {
      const { http } = scriptedTransport(hanging);
      const controller = new AbortController();
      const pending = GRANTS[grant](over(http), controller.signal);
      await Promise.resolve();
      controller.abort(new Error(`run cancelled: ${DESCRIPTION_SENTINEL}`));
      const result = await pending;
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expectNoMaterial(result, DESCRIPTION_SENTINEL);
    });
  }
});

// ── Bodies outside the transport's contract ──────────────────────────────────

describe("a body that is no JSON object", () => {
  // The transport's type promises an object; wire data is unknown, so an out-of-contract fake resolves with anything.
  const answering = (status: number, json: unknown) => lawlessTransport(async () => ({ status, json }));
  const NON_OBJECTS: readonly (readonly [string, unknown])[] = [
    ["null", null],
    ["undefined", undefined],
    ["an array", [ACCESS_BODY]],
    ["a string", "<html>502 Bad Gateway</html>"],
    ["a number", 42],
  ];

  for (const grant of GRANT_NAMES) {
    test.each(NON_OBJECTS)(`${grant}: a 2xx with %s is no answer, the classifier's network fault`, async (_, json) => {
      const { http } = answering(200, json);
      expect(await GRANTS[grant](over(http), liveSignal())).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
    });

    test.each(NON_OBJECTS)(`${grant}: a settled 4xx with %s is classified by its status alone`, async (_, json) => {
      const { http } = answering(400, json);
      expect(await GRANTS[grant](over(http), liveSignal())).toEqual({
        ok: false,
        error: classified(grant, { kind: "status", status: 400, errorCodes: [] }),
      });
    });

    test.each(NON_OBJECTS)(`${grant}: a 503 with %s is unreachable{status 503}`, async (_, json) => {
      const { http } = answering(503, json);
      expect<unknown>(await GRANTS[grant](over(http), liveSignal())).toEqual({
        ok: false,
        error: { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 } },
      });
    });
  }
});

// ── Write-once custody: who reads refresh_token ──────────────────────────────

describe("refresh_token is read by on-behalf-of only", () => {
  // A 2xx body whose refresh_token cannot be read: any read of it throws.
  const trapped = (): Record<string, unknown> => ({
    ...ACCESS_BODY,
    get refresh_token(): string {
      throw new Error(`refresh_token was read: ${ROTATED_REFRESH}`);
    },
  });

  test.each(["client_credentials", "refresh"] as const)("D1: a %s 2xx yields its credential without reading refresh_token", async (grant) => {
    const { http } = scriptedTransport(issued(trapped()));
    const result = await GRANTS[grant](over(http), liveSignal());
    if (!result.ok) throw new Error(`expected a credential, got ${JSON.stringify(result.error)}`);
    expectCredential(result.value, ACCESS_TOKEN, 3599);
  });

  test("on-behalf-of is the grant that reads it", async () => {
    let reads = 0;
    const body = {
      ...ACCESS_BODY,
      get refresh_token(): string {
        reads += 1;
        return REFRESH_TOKEN;
      },
    };
    const { http } = scriptedTransport(issued(body));
    const established = await GRANTS["on-behalf-of"](over(http), liveSignal());
    if (!established.ok) throw new Error(`expected establishment, got ${JSON.stringify(established.error)}`);
    expect(revealSecret(established.value.refresh)).toBe(REFRESH_TOKEN);
    expect(reads).toBeGreaterThan(0);
  });
});

describe("status boundaries", () => {
  for (const grant of GRANT_NAMES) {
    test.each([
      [199, false],
      [200, true],
      [299, true],
      [300, false],
    ])(`${grant}: status %p issues a credential: %p`, async (status, issues) => {
      const { http } = scriptedTransport({ status, json: { ...ACCESS_BODY, refresh_token: REFRESH_TOKEN } });
      const result = await GRANTS[grant](over(http), liveSignal());
      expect(result.ok).toBe(issues);
      if (!issues) expect(result).toEqual({ ok: false, error: classified(grant, expectedFailure(status, undefined, undefined)) });
    });
  }
});
