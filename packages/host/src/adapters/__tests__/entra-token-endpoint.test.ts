/**
 * Tests for entra-token-endpoint.ts: the shared Entra v2.0 token-endpoint
 * module both identity-model adapters request through (AD-3, AD-6, AD-8).
 *
 * - the form bodies: client_credentials (to a resource, and the agent-id
 *   blueprint exchange with fmi_path), on-behalf-of with offline_access, and
 *   refresh; every client authenticates with a jwt-bearer client_assertion, and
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
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type {
  AcquiredCredential,
  AppAcquisitionFault,
  DelegatedGrantFault,
  FederatedAssertion,
  OAuthErrorCode,
  ResourceAudience,
  TokenEndpointFailure,
} from "../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { gateAdmitted } from "../../domain/capability-gate.js";
import { base64url } from "../../domain/base64url.js";
import { inspectFederatedAssertion } from "../../domain/federated-assertion.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type {
  AdmittedCapability,
  EntraClientId,
  EntraTenantId,
  TokenEndpointTransport,
  VerifiedDelegationGrant,
} from "../../domain/run-authority-contract.js";
import { classifyTokenEndpointError } from "../../domain/token-endpoint-error.js";
import {
  requestClientCredentials,
  requestOnBehalfOf,
  requestRefresh,
  type EntraClient,
} from "../entra-token-endpoint.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The configuration parser that mints these brands is not this module's; the
// casts stand in for its already-validated output.
const TENANT = "0f1e2d3c-4b5a-4968-8776-655443322110" as EntraTenantId;
const BLUEPRINT = "1a2b3c4d-0000-4000-8000-000000000001" as EntraClientId;
const AGENT_IDENTITY = "1a2b3c4d-0000-4000-8000-000000000002" as EntraClientId;
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const JWT_BEARER_CLIENT_ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** An admitted capability built the way production builds one: through the parsed catalog. */
const admitted = (name: string): AdmittedCapability => {
  const catalog = parseCapabilityCatalog({ [name]: { authority: "app", resource: "graph" } });
  const scope = catalog.ok ? catalog.value.get(name) : undefined;
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  return admittedCapabilityOf(scope);
};

const MAIL_SEND = admitted("msgraph:mail.send");

/** The audience gateAdmitted derives for the capability: the only ResourceAudience builder. */
const GRAPH: ResourceAudience = (() => {
  const decision = gateAdmitted(MAIL_SEND, new Set([MAIL_SEND.name]), undefined);
  if (decision.kind !== "gated") throw new Error("fixture: expected a gated capability");
  return decision.gated.audience;
})();

const segment = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** The agent's realm assertion, through the production inspection. */
const REALM_JWT = `${segment({ alg: "RS256" })}.${segment({
  aud: "api://AzureADTokenExchange",
  scope: `entra-exchange ${MAIL_SEND.name}`,
  sub: "service-account-agent",
})}.cmVhbG0tc2lnbmF0dXJl`;

const REALM_ASSERTION: FederatedAssertion = (() => {
  const inspected = inspectFederatedAssertion(REALM_JWT, MAIL_SEND);
  if (!inspected.ok) throw new Error("fixture: the realm assertion must federate");
  return inspected.value;
})();

const USER_TOKEN = "user-token-sentinel-6f0c";
const ACCESS_TOKEN = "access-token-sentinel-91aa";
const REFRESH_TOKEN = "refresh-token-sentinel-3b7e";
const ROTATED_REFRESH = "rotated-refresh-sentinel-d2c4";
const T1_TOKEN = "t1-token-sentinel-58fe";
const DESCRIPTION_SENTINEL = "description-sentinel-a1b2";

// admitDelegatedPresentation is the only builder of a VerifiedDelegationGrant;
// this module reads only its token, so the fixture carries that and opaque claims.
const USER: VerifiedDelegationGrant = {
  token: redactSecret(USER_TOKEN),
  claims: {},
} as unknown as VerifiedDelegationGrant;

const appClient: EntraClient = {
  tenant: TENANT,
  clientId: AGENT_IDENTITY,
  assertion: { kind: "realm-assertion", assertion: REALM_ASSERTION },
};

type EndpointAnswer = Awaited<ReturnType<TokenEndpointTransport["post"]>>;

type Call = { readonly url: string; readonly form: URLSearchParams };

/** A call-recording HttpPost answering with the scripted responses in order, the last one repeating. */
const scripted = (...responses: readonly (EndpointAnswer | (() => Promise<EndpointAnswer>))[]) => {
  const calls: Call[] = [];
  const http: TokenEndpointTransport = {
    post: async (url, body) => {
      calls.push({ url, form: new URLSearchParams(body) });
      const next = responses[Math.min(calls.length - 1, responses.length - 1)];
      if (next === undefined) throw new Error("fixture: no scripted response");
      return typeof next === "function" ? next() : next;
    },
  };
  return { http, calls };
};

const issued = (json: Record<string, unknown>): EndpointAnswer => ({ status: 200, json });
const ACCESS_BODY = { token_type: "Bearer", access_token: ACCESS_TOKEN, expires_in: 3599 };

const signal = (): AbortSignal => new AbortController().signal;

const formOf = (calls: readonly Call[], index = 0): Record<string, string> => {
  const call = calls[index];
  if (call === undefined) throw new Error(`expected a request at ${index}`);
  return Object.fromEntries(call.form.entries());
};

/** T1 as production obtains it: the blueprint exchange's credential. */
const obtainT1 = async (): Promise<AcquiredCredential> => {
  const { http } = scripted(issued({ access_token: T1_TOKEN, expires_in: 3600 }));
  const t1 = await requestClientCredentials(
    http,
    { kind: "blueprint-exchange", tenant: TENANT, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
    signal(),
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

// The three grants, each with the scripted answer its 2xx parser needs.
const GRANTS = {
  client_credentials: (http: TokenEndpointTransport, s: AbortSignal) =>
    requestClientCredentials(http, { kind: "resource", client: appClient, resource: GRAPH }, s),
  "on-behalf-of": (http: TokenEndpointTransport, s: AbortSignal) => requestOnBehalfOf(http, appClient, USER, GRAPH, s),
  refresh: (http: TokenEndpointTransport, s: AbortSignal) => requestRefresh(http, appClient, redactSecret(REFRESH_TOKEN), GRAPH, s),
} as const;
const GRANT_NAMES = ["client_credentials", "on-behalf-of", "refresh"] as const;
type GrantName = (typeof GRANT_NAMES)[number];

/** The classifier's answer for an Entra failure on `grant`: the oracle every failed request must agree with. */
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
    const { http, calls } = scripted(issued(ACCESS_BODY));
    await GRANTS.client_credentials(http, signal());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls)).toEqual({
      grant_type: "client_credentials",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      scope: "https://graph.microsoft.com/.default",
    });
  });

  test("the blueprint exchange: client_id the blueprint, the token-exchange scope, fmi_path the agent identity", async () => {
    const { http, calls } = scripted(issued({ access_token: T1_TOKEN, expires_in: 3600 }));
    const t1 = await requestClientCredentials(
      http,
      { kind: "blueprint-exchange", tenant: TENANT, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
      signal(),
    );
    expect(calls[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls)).toEqual({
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
    const { http, calls } = scripted(issued(ACCESS_BODY));
    const client: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "t1", t1 } };
    const acquired = await requestClientCredentials(http, { kind: "resource", client, resource: GRAPH }, signal());
    expect(formOf(calls).client_assertion).toBe(T1_TOKEN);
    expect(formOf(calls).client_id).toBe(AGENT_IDENTITY);
    expect(formOf(calls).fmi_path).toBeUndefined();
    if (!acquired.ok) throw new Error("expected a credential");
    expectCredential(acquired.value, ACCESS_TOKEN, 3599);
  });

  test("on-behalf-of: the user's token is the assertion, the agent's own assertion authenticates, offline_access requested", async () => {
    const { http, calls } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    await GRANTS["on-behalf-of"](http, signal());
    expect(calls[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      assertion: USER_TOKEN,
      requested_token_use: "on_behalf_of",
      scope: "https://graph.microsoft.com/.default offline_access",
    });
  });

  test("on-behalf-of as the agent identity presents T1, never the user's token, as its client_assertion (FR-002)", async () => {
    const t1 = await obtainT1();
    const { http, calls } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    const client: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "t1", t1 } };
    await requestOnBehalfOf(http, client, USER, GRAPH, signal());
    expect(formOf(calls).client_assertion).toBe(T1_TOKEN);
    expect(formOf(calls).assertion).toBe(USER_TOKEN);
  });

  test("refresh: the stored refresh credential, the agent's own assertion, scope <resource>/.default", async () => {
    const { http, calls } = scripted(issued(ACCESS_BODY));
    await GRANTS.refresh(http, signal());
    expect(calls[0]?.url).toBe(TOKEN_URL);
    expect(formOf(calls)).toEqual({
      grant_type: "refresh_token",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: REALM_JWT,
      refresh_token: REFRESH_TOKEN,
      scope: "https://graph.microsoft.com/.default",
    });
  });

  test("FR-012: no request of any grant carries a client secret or a certificate", async () => {
    const t1 = await obtainT1();
    const t1Client: EntraClient = { tenant: TENANT, clientId: AGENT_IDENTITY, assertion: { kind: "t1", t1 } };
    const { http, calls } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    for (const grant of GRANT_NAMES) await GRANTS[grant](http, signal());
    await requestClientCredentials(http, { kind: "resource", client: t1Client, resource: GRAPH }, signal());
    await requestOnBehalfOf(http, t1Client, USER, GRAPH, signal());
    await requestRefresh(http, t1Client, redactSecret(REFRESH_TOKEN), GRAPH, signal());
    await requestClientCredentials(
      http,
      { kind: "blueprint-exchange", tenant: TENANT, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
      signal(),
    );
    expect(calls).toHaveLength(7);
    for (const call of calls) {
      const keys = [...call.form.keys()];
      expect(keys.filter((key) => /secret|certificate|x5t|x5c|password/i.test(key))).toEqual([]);
      expect(call.form.get("client_assertion_type")).toBe(JWT_BEARER_CLIENT_ASSERTION);
      expect([REALM_JWT, T1_TOKEN]).toContain(call.form.get("client_assertion") ?? "");
    }
  });
});

// ── The endpoint URL ─────────────────────────────────────────────────────────

describe("the tenant's endpoint", () => {
  test.each(["", "contoso.onmicrosoft.com", "common", `${TENANT}/../evil`, `${TENANT}?x=1`, "not-a-guid"])(
    "a tenant that is no GUID (%p) is refused unconfigured{ENTRA_TENANT_ID, rejected} for every grant, with zero egress",
    async (tenant) => {
      const client: EntraClient = { ...appClient, tenant: tenant as EntraTenantId };
      const { http, calls } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
      const results = [
        await requestClientCredentials(http, { kind: "resource", client, resource: GRAPH }, signal()),
        await requestClientCredentials(
          http,
          { kind: "blueprint-exchange", tenant: tenant as EntraTenantId, blueprint: BLUEPRINT, agentIdentity: AGENT_IDENTITY, assertion: REALM_ASSERTION },
          signal(),
        ),
        await requestOnBehalfOf(http, client, USER, GRAPH, signal()),
        await requestRefresh(http, client, redactSecret(REFRESH_TOKEN), GRAPH, signal()),
      ];
      for (const result of results) {
        expect(result).toEqual({ ok: false, error: { kind: "unconfigured", why: "rejected", keys: ["ENTRA_TENANT_ID"] } });
      }
      expect(calls).toHaveLength(0);
    },
  );

  test("an upper-case GUID tenant is accepted, the URL carrying its lowercase spelling", async () => {
    const upper = TENANT.toUpperCase() as EntraTenantId;
    const { http, calls } = scripted(issued(ACCESS_BODY));
    const acquired = await requestClientCredentials(
      http,
      { kind: "resource", client: { ...appClient, tenant: upper }, resource: GRAPH },
      signal(),
    );
    expect(acquired.ok).toBe(true);
    expect(calls[0]?.url).toBe(TOKEN_URL);
  });
});

// ── 2xx answers ──────────────────────────────────────────────────────────────

describe("2xx answers", () => {
  test("client_credentials yields the credential, its token redacted under every rendering", async () => {
    const { http } = scripted(issued({ ...ACCESS_BODY, refresh_token: ROTATED_REFRESH }));
    const acquired = await GRANTS.client_credentials(http, signal());
    if (!acquired.ok) throw new Error(`expected a credential, got ${JSON.stringify(acquired.error)}`);
    expectCredential(acquired.value, ACCESS_TOKEN, 3599);
    expectNoMaterial(acquired, ACCESS_TOKEN, ROTATED_REFRESH, REALM_JWT);
  });

  test("every 2xx status is an issued answer", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 200, max: 299 }), fc.constantFrom(...GRANT_NAMES), async (status, grant) => {
        const { http } = scripted({ status, json: { ...ACCESS_BODY, refresh_token: REFRESH_TOKEN } });
        const result = await GRANTS[grant](http, signal());
        expect(result.ok).toBe(true);
      }),
    );
  });

  test("on-behalf-of yields the access credential and the refresh credential, both redacted", async () => {
    const { http } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
    const established = await GRANTS["on-behalf-of"](http, signal());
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
    const { http } = scripted(issued({ ...ACCESS_BODY, ...extra }));
    const established = await GRANTS["on-behalf-of"](http, signal());
    expect(established).toEqual({ ok: false, error: { kind: "unconfigured", why: "rejected", keys: ["offline_access"] } });
    expectNoMaterial(established, ACCESS_TOKEN);
  });

  test("D1: a refresh_token in a 2xx refresh answer never reaches the result", async () => {
    const { http } = scripted(issued({ ...ACCESS_BODY, refresh_token: ROTATED_REFRESH }));
    const redeemed = await GRANTS.refresh(http, signal());
    if (!redeemed.ok) throw new Error(`expected a credential, got ${JSON.stringify(redeemed.error)}`);
    expectCredential(redeemed.value, ACCESS_TOKEN, 3599);
    expectNoMaterial(redeemed, ROTATED_REFRESH, REFRESH_TOKEN, ACCESS_TOKEN);
  });

  test("a refresh 2xx without a refresh_token is still a credential", async () => {
    const { http } = scripted(issued(ACCESS_BODY));
    const redeemed = await GRANTS.refresh(http, signal());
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
      const { http } = scripted(issued(json));
      const result = await GRANTS[grant](http, signal());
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
      fc.asyncProperty(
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
          const { http, calls } = scripted({ status, json });
          const result = await GRANTS[grant](http, signal());
          expect(calls).toHaveLength(1);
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
        const { http } = scripted({
          status: 400,
          json: { error: "invalid_client", error_codes: [aadsts], error_description: DESCRIPTION_SENTINEL },
        });
        const result = await GRANTS[grant](http, signal());
        expect<unknown>(result).toEqual({ ok: false, error: { kind: "federation-rejected", reason, aadsts } });
        expectNoMaterial(result, DESCRIPTION_SENTINEL);
      }
      const { http } = scripted({ status: 503, json: {} });
      expect<unknown>(await GRANTS[grant](http, signal())).toEqual({
        ok: false,
        error: { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 } },
      });
    }
  });

  test("Entra's refusal of a refresh is reauthorization-required{refused}, never an app fallback", async () => {
    const { http, calls } = scripted({ status: 400, json: { error: "invalid_grant", error_codes: [70043] } });
    const redeemed = await GRANTS.refresh(http, signal());
    expect(redeemed).toEqual({ ok: false, error: { kind: "reauthorization-required", reason: "refused" } });
    expect(calls).toHaveLength(1);
  });

  test("D8 b: a missing delegated-permission consent on on-behalf-of is unconfigured", async () => {
    const { http } = scripted({ status: 400, json: { error: "invalid_grant", error_codes: [65001] } });
    expect(await GRANTS["on-behalf-of"](http, signal())).toEqual({
      ok: false,
      error: { kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] },
    });
  });

  test("a client_credentials refusal never classifies to reauthorization-required", async () => {
    const { http } = scripted({ status: 400, json: { error: "invalid_grant" } });
    const result = await GRANTS.client_credentials(http, signal());
    expect<unknown>(result).toEqual({ ok: false, error: classified("client_credentials", expectedFailure(400, "invalid_grant", undefined)) });
    expect(result.ok ? undefined : result.error.kind).not.toBe("reauthorization-required");
  });
});

// ── Transport failures ───────────────────────────────────────────────────────

describe("transport failures", () => {
  const rejecting = (error: unknown) => scripted(() => Promise.reject(error));

  /** A transport whose post throws before returning any promise, counting its calls. */
  const throwing = (error: unknown) => {
    let calls = 0;
    const http: TokenEndpointTransport = {
      post: () => {
        calls += 1;
        throw error;
      },
    };
    return { http, calls: () => calls };
  };

  for (const grant of GRANT_NAMES) {
    test(`${grant}: a transport that throws synchronously is the classifier's network fault, its text dropped`, async () => {
      const { http, calls } = throwing(new TypeError(`invalid url: ${DESCRIPTION_SENTINEL}`));
      const result = await GRANTS[grant](http, signal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "network" } } });
      expect(calls()).toBe(1);
      expectNoMaterial(result, DESCRIPTION_SENTINEL);
    });

    test(`${grant}: a synchronously thrown deadline is the classifier's timeout fault`, async () => {
      const { http } = throwing(new DOMException("The operation timed out.", "TimeoutError"));
      expect(await GRANTS[grant](http, signal())).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
    });

    test(`${grant}: a request deadline is the classifier's timeout fault`, async () => {
      const { http, calls } = rejecting(new DOMException("The operation timed out.", "TimeoutError"));
      const result = await GRANTS[grant](http, signal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } } });
      expect(calls).toHaveLength(1);
    });

    test(`${grant}: an aborted request is the classifier's timeout fault`, async () => {
      const { http } = rejecting(new DOMException("aborted", "AbortError"));
      expect(await GRANTS[grant](http, signal())).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
    });

    test(`${grant}: any other transport rejection is the classifier's network fault, its text dropped`, async () => {
      const { http, calls } = rejecting(new TypeError(`fetch failed: ${DESCRIPTION_SENTINEL}`));
      const result = await GRANTS[grant](http, signal());
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
      expect(result).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "network" } } });
      expect(calls).toHaveLength(1);
      expectNoMaterial(result, DESCRIPTION_SENTINEL);
    });

    test(`${grant}: an already-aborted signal is a timeout with zero egress`, async () => {
      const { http, calls } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
      const controller = new AbortController();
      controller.abort();
      const result = await GRANTS[grant](http, controller.signal);
      expect(result).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expect(calls).toHaveLength(0);
    });

    test(`${grant}: an abort while the request is in flight settles it as a timeout`, async () => {
      const { http, calls } = scripted(() => new Promise<EndpointAnswer>(() => {}));
      const controller = new AbortController();
      const pending = GRANTS[grant](http, controller.signal);
      await Promise.resolve();
      controller.abort();
      expect(await pending).toEqual({ ok: false, error: classified(grant, { kind: "timeout" }) });
      expect(calls).toHaveLength(1);
    });

    test(`${grant}: an answer that arrives first wins over a later abort`, async () => {
      const { http } = scripted(issued({ ...ACCESS_BODY, refresh_token: REFRESH_TOKEN }));
      const controller = new AbortController();
      const result = await GRANTS[grant](http, controller.signal);
      controller.abort();
      expect(result.ok).toBe(true);
    });

    test(`${grant}: an abort with the caller's own reason is still a timeout, the reason dropped`, async () => {
      const { http } = scripted(() => new Promise<EndpointAnswer>(() => {}));
      const controller = new AbortController();
      const pending = GRANTS[grant](http, controller.signal);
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
  const answering = (status: number, json: unknown): EndpointAnswer => ({ status, json }) as unknown as EndpointAnswer;
  const NON_OBJECTS: readonly (readonly [string, unknown])[] = [
    ["null", null],
    ["undefined", undefined],
    ["an array", [ACCESS_BODY]],
    ["a string", "<html>502 Bad Gateway</html>"],
    ["a number", 42],
  ];

  for (const grant of GRANT_NAMES) {
    test.each(NON_OBJECTS)(`${grant}: a 2xx with %s is no answer, the classifier's network fault`, async (_, json) => {
      const { http } = scripted(answering(200, json));
      expect(await GRANTS[grant](http, signal())).toEqual({ ok: false, error: classified(grant, { kind: "network" }) });
    });

    test.each(NON_OBJECTS)(`${grant}: a settled 4xx with %s is classified by its status alone`, async (_, json) => {
      const { http } = scripted(answering(400, json));
      expect(await GRANTS[grant](http, signal())).toEqual({
        ok: false,
        error: classified(grant, { kind: "status", status: 400, errorCodes: [] }),
      });
    });

    test.each(NON_OBJECTS)(`${grant}: a 503 with %s is unreachable{status 503}`, async (_, json) => {
      const { http } = scripted(answering(503, json));
      expect<unknown>(await GRANTS[grant](http, signal())).toEqual({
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
    const { http } = scripted(issued(trapped()));
    const result = await GRANTS[grant](http, signal());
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
    const { http } = scripted(issued(body));
    const established = await GRANTS["on-behalf-of"](http, signal());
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
      const { http } = scripted({ status, json: { ...ACCESS_BODY, refresh_token: REFRESH_TOKEN } });
      const result = await GRANTS[grant](http, signal());
      expect(result.ok).toBe(issues);
      if (!issues) expect(result).toEqual({ ok: false, error: classified(grant, expectedFailure(status, undefined, undefined)) });
    });
  }
});
