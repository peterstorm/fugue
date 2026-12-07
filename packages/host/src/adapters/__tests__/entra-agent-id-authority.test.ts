/**
 * Tests for entra-agent-id-authority.ts: the Entra Agent ID model's
 * EntraAgentAuthority (AD-3, AS-011, FR-011, FR-012).
 *
 * - every grant is two steps, in order: the blueprint's client_credentials
 *   exchange (client_id=blueprint, scope=api://AzureADTokenExchange/.default,
 *   fmi_path=<agent identity>, client_assertion=<realm assertion>) yielding T1,
 *   then the grant itself as the agent identity with client_assertion=T1
 * - acquireApp's second step is client_credentials to `<resource>/.default`;
 *   establishDelegation's is on-behalf-of the user for exactly the request's
 *   permissions with offline_access; redeemDelegation's is the refresh for
 *   the same permissions, neither ever `.default` (ADR-0106)
 * - a failed blueprint exchange ends the grant with its fault and no second
 *   request: the user's token and the refresh credential never leave; an
 *   abort between the steps sends no second request either
 * - the credential is issued to the identity ref's agent identity, and step 1
 *   authenticates as the ref's own blueprint in the ref's tenant: one agent's
 *   ref never reaches another agent's blueprint (NFR-011); a ref of the
 *   app-registration model fails closed with zero egress
 * - no body ever carries a client secret or a certificate (FR-012)
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { EntraIdentityRef } from "../../domain/capability-authority-contract.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type { EntraClientId, EntraTenantId, TokenEndpointTransport } from "../../domain/run-authority-contract.js";
import { createAgentIdAuthority } from "../entra-agent-id-authority.js";
import { entraIdentityOf, TENANT } from "./fixtures/capability-authority-kit.js";
import { grantCarrying } from "./fixtures/delegation-deployment.js";
import { collectLogs } from "./fixtures/log-capture.js";
import { liveSignal, scriptedTransport, type EndpointAnswer, type Posted } from "./fixtures/scripted-transport.js";
import { DELEGATED_GRAPH, DELEGATED_GRAPH_SCOPE, GRAPH, REALM_ASSERTION, REALM_JWT } from "./fixtures/token-request.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The configuration parser that mints these brands is not this module's; the
// casts stand in for its already-validated output.
const BLUEPRINT = "1a2b3c4d-0000-4000-8000-000000000001" as EntraClientId;
const AGENT_IDENTITY = "1a2b3c4d-0000-4000-8000-000000000002" as EntraClientId;
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const JWT_BEARER_CLIENT_ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const TOKEN_EXCHANGE_SCOPE = "api://AzureADTokenExchange/.default";
const GRAPH_DEFAULT_SCOPE = "https://graph.microsoft.com/.default";

/** An agent identity under its agent's own blueprint, branded by the kit (fixtures/capability-authority-kit.ts). */
const identityRef = (identity: EntraClientId, blueprint: EntraClientId = BLUEPRINT): EntraIdentityRef =>
  entraIdentityOf(identity, { kind: "agent-id", blueprint });

const IDENTITY = identityRef(AGENT_IDENTITY);

// GRAPH (gateAdmitted's audience) and REALM_ASSERTION (inspectFederatedAssertion over
// REALM_JWT) come from fixtures/token-request.ts; the adapter reads only the audience
// and the assertion's token.

const USER_TOKEN = "user-token-sentinel-6f0c";
const T1_TOKEN = "t1-token-sentinel-58fe";
const ACCESS_TOKEN = "access-token-sentinel-91aa";
const REFRESH_TOKEN = "refresh-token-sentinel-3b7e";
const ROTATED_REFRESH = "rotated-refresh-sentinel-d2c4";

// A grant built by both admission passes (fixtures/delegation-deployment.ts); the adapter reads only its token.
const USER = grantCarrying(USER_TOKEN);

const T1_ANSWER: EndpointAnswer = { status: 200, json: { access_token: T1_TOKEN, expires_in: 3600 } };
const ACCESS_ANSWER: EndpointAnswer = { status: 200, json: { access_token: ACCESS_TOKEN, expires_in: 3599 } };
const OBO_ANSWER: EndpointAnswer = {
  status: 200,
  json: { access_token: ACCESS_TOKEN, expires_in: 3599, refresh_token: REFRESH_TOKEN },
};
const REFRESH_ANSWER: EndpointAnswer = {
  status: 200,
  json: { access_token: ACCESS_TOKEN, expires_in: 3599, refresh_token: ROTATED_REFRESH },
};
const FEDERATION_REFUSED: EndpointAnswer = {
  status: 401,
  json: { error: "invalid_client", error_codes: [700213], error_description: "AADSTS700213: subject mismatch" },
};

/** The blueprint answers T1, and the caller's signal aborts as that answer arrives: between the two steps. */
const abortingAfterT1 = () => {
  const controller = new AbortController();
  const { http, calls } = scriptedTransport(async () => {
    controller.abort();
    return T1_ANSWER;
  });
  return { http, calls, signal: controller.signal };
};

const TIMED_OUT = { ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "timeout" } } };

const authorityOver = (http: TokenEndpointTransport) => createAgentIdAuthority({ endpoint: { http, logger: collectLogs().logger } });

/** Step 1: the blueprint presents the realm assertion for the agent identity (fmi_path). */
const expectBlueprintExchange = (
  call: Posted | undefined,
  agentIdentity: EntraClientId = AGENT_IDENTITY,
  blueprint: EntraClientId = BLUEPRINT,
  tokenUrl: string = TOKEN_URL,
): void => {
  expect(call?.url).toBe(tokenUrl);
  expect(call?.form).toEqual({
    grant_type: "client_credentials",
    client_id: blueprint,
    client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
    client_assertion: REALM_JWT,
    scope: TOKEN_EXCHANGE_SCOPE,
    fmi_path: agentIdentity,
  });
};

/** No client secret, certificate or user token as client authentication, in any request (FR-002, FR-012). */
const expectNoStaticCredential = (calls: readonly Posted[]): void => {
  for (const { form } of calls) {
    expect(Object.keys(form)).not.toContain("client_secret");
    expect(Object.keys(form).some((name) => name.includes("certificate"))).toBe(false);
    expect(form.client_assertion).not.toBe(USER_TOKEN);
  }
};

// ── acquireApp ───────────────────────────────────────────────────────────────

describe("createAgentIdAuthority — acquireApp", () => {
  test("AS-011: exchanges the realm assertion at the blueprint for T1, then acquires as the agent identity with T1", async () => {
    const { http, calls } = scriptedTransport(T1_ANSWER, ACCESS_ANSWER);

    const acquired = await authorityOver(http).acquireApp(IDENTITY, REALM_ASSERTION, GRAPH, liveSignal());

    expect(calls()).toHaveLength(2);
    expectBlueprintExchange(calls()[0]);
    expect(calls()[1]?.url).toBe(TOKEN_URL);
    expect(calls()[1]?.form).toEqual({
      grant_type: "client_credentials",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: T1_TOKEN,
      scope: GRAPH_DEFAULT_SCOPE,
    });
    if (!acquired.ok) throw new Error(`expected a credential, got ${JSON.stringify(acquired.error)}`);
    expect(revealSecret(acquired.value.accessToken)).toBe(ACCESS_TOKEN);
    expect<number>(acquired.value.expiresInSec).toBe(3599);
    expectNoStaticCredential(calls());
  });

  test("a refused blueprint exchange is its classified fault, and the agent identity is never asked", async () => {
    const { http, calls } = scriptedTransport(FEDERATION_REFUSED);

    const acquired = await authorityOver(http).acquireApp(IDENTITY, REALM_ASSERTION, GRAPH, liveSignal());

    expect(calls()).toHaveLength(1);
    expect<unknown>(acquired).toEqual({ ok: false, error: { kind: "federation-rejected", reason: "subject", aadsts: 700213 } });
  });

  test("a failed agent-identity step is its classified fault", async () => {
    const { http, calls } = scriptedTransport(T1_ANSWER, { status: 503, json: {} });

    const acquired = await authorityOver(http).acquireApp(IDENTITY, REALM_ASSERTION, GRAPH, liveSignal());

    expect(calls()).toHaveLength(2);
    expect<unknown>(acquired).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 } } });
  });

  test("an abort after T1 sends no second request: the grant is unreachable{timeout}", async () => {
    const { http, calls, signal: aborting } = abortingAfterT1();

    const acquired = await authorityOver(http).acquireApp(IDENTITY, REALM_ASSERTION, GRAPH, aborting);

    expect(calls()).toHaveLength(1);
    expectBlueprintExchange(calls()[0]);
    expect<unknown>(acquired).toEqual(TIMED_OUT);
  });

  test("the credential is issued to the identity ref's agent identity: fmi_path and the second client_id are that identity", async () => {
    const guid = fc.uuid({ version: 4 }).map((value) => value as EntraClientId);
    await fc.assert(
      fc.asyncProperty(guid, async (agentIdentity) => {
        const { http, calls } = scriptedTransport(T1_ANSWER, ACCESS_ANSWER);

        await authorityOver(http).acquireApp(identityRef(agentIdentity), REALM_ASSERTION, GRAPH, liveSignal());

        expectBlueprintExchange(calls()[0], agentIdentity);
        expect(calls()[1]?.form.client_id).toBe(agentIdentity);
      }),
      { numRuns: 50 },
    );
  });

  test("NFR-011: step 1 authenticates as the ref's own blueprint, at the ref's tenant: never a blueprint the ref does not name", async () => {
    const guid = fc.uuid({ version: 4 });
    await fc.assert(
      fc.asyncProperty(guid, guid, guid, async (tenant, blueprint, agentIdentity) => {
        const { http, calls } = scriptedTransport(T1_ANSWER, ACCESS_ANSWER);
        const ref = entraIdentityOf(agentIdentity, { kind: "agent-id", blueprint }, tenant as EntraTenantId);

        await authorityOver(http).acquireApp(ref, REALM_ASSERTION, GRAPH, liveSignal());

        const tokenUrl = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
        expectBlueprintExchange(calls()[0], agentIdentity as EntraClientId, blueprint as EntraClientId, tokenUrl);
        expect(calls()[1]?.url).toBe(tokenUrl);
      }),
      { numRuns: 50 },
    );
  });

  test("two agents' refs exchange at two blueprints: one authority never mixes them", async () => {
    const OTHER_BLUEPRINT = "1a2b3c4d-0000-4000-8000-000000000003" as EntraClientId;
    const OTHER_IDENTITY = "1a2b3c4d-0000-4000-8000-000000000004" as EntraClientId;
    const { http, calls } = scriptedTransport(T1_ANSWER, ACCESS_ANSWER, T1_ANSWER, ACCESS_ANSWER);
    const authority = authorityOver(http);

    await authority.acquireApp(IDENTITY, REALM_ASSERTION, GRAPH, liveSignal());
    await authority.acquireApp(identityRef(OTHER_IDENTITY, OTHER_BLUEPRINT), REALM_ASSERTION, GRAPH, liveSignal());

    expectBlueprintExchange(calls()[0], AGENT_IDENTITY, BLUEPRINT);
    expectBlueprintExchange(calls()[2], OTHER_IDENTITY, OTHER_BLUEPRINT);
  });
});

// ── A ref of the other model ─────────────────────────────────────────────────

describe("createAgentIdAuthority — a ref with no blueprint fails closed", () => {
  // The wiring never pairs this adapter with an app-registration ref; if one
  // arrived, there is no blueprint to authenticate as, so nothing is sent.
  const APP_REGISTRATION_REF = entraIdentityOf(AGENT_IDENTITY);
  const UNCONFIGURED = { ok: false, error: { kind: "unconfigured", why: "absent", keys: ["ENTRA_AGENT_IDENTITIES"] } };

  test("acquireApp, establishDelegation and redeemDelegation answer unconfigured with zero egress", async () => {
    const { http, calls } = scriptedTransport(T1_ANSWER);
    const authority = authorityOver(http);

    expect<unknown>(await authority.acquireApp(APP_REGISTRATION_REF, REALM_ASSERTION, GRAPH, liveSignal())).toEqual(UNCONFIGURED);
    expect<unknown>(
      await authority.establishDelegation(APP_REGISTRATION_REF, REALM_ASSERTION, USER, DELEGATED_GRAPH, liveSignal()),
    ).toEqual(UNCONFIGURED);
    expect<unknown>(
      await authority.redeemDelegation(APP_REGISTRATION_REF, REALM_ASSERTION, redactSecret(REFRESH_TOKEN), DELEGATED_GRAPH, liveSignal()),
    ).toEqual(UNCONFIGURED);
    expect(calls()).toHaveLength(0);
  });
});

// ── establishDelegation ──────────────────────────────────────────────────────

describe("createAgentIdAuthority — establishDelegation", () => {
  test("AS-011: T1 from the blueprint, then on-behalf-of the user as the agent identity with T1 and offline_access", async () => {
    const { http, calls } = scriptedTransport(T1_ANSWER, OBO_ANSWER);

    const established = await authorityOver(http).establishDelegation(IDENTITY, REALM_ASSERTION, USER, DELEGATED_GRAPH, liveSignal());

    expect(calls()).toHaveLength(2);
    expectBlueprintExchange(calls()[0]);
    expect(calls()[1]?.url).toBe(TOKEN_URL);
    expect(calls()[1]?.form).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: T1_TOKEN,
      assertion: USER_TOKEN,
      requested_token_use: "on_behalf_of",
      scope: `${DELEGATED_GRAPH_SCOPE} offline_access`,
    });
    if (!established.ok) throw new Error(`expected an establishment, got ${JSON.stringify(established.error)}`);
    expect(revealSecret(established.value.access.accessToken)).toBe(ACCESS_TOKEN);
    expect(revealSecret(established.value.refresh)).toBe(REFRESH_TOKEN);
    expectNoStaticCredential(calls());
  });

  test("a refused blueprint exchange ends establishment before the user's token leaves", async () => {
    const { http, calls } = scriptedTransport(FEDERATION_REFUSED);

    const established = await authorityOver(http).establishDelegation(IDENTITY, REALM_ASSERTION, USER, DELEGATED_GRAPH, liveSignal());

    expect(calls()).toHaveLength(1);
    expect(JSON.stringify(calls())).not.toContain(USER_TOKEN);
    expect<unknown>(established).toEqual({ ok: false, error: { kind: "federation-rejected", reason: "subject", aadsts: 700213 } });
  });

  test("an abort after T1 sends no second request: the user's token never leaves, and establishment is unreachable{timeout}", async () => {
    const { http, calls, signal: aborting } = abortingAfterT1();

    const established = await authorityOver(http).establishDelegation(IDENTITY, REALM_ASSERTION, USER, DELEGATED_GRAPH, aborting);

    expect(calls()).toHaveLength(1);
    expectBlueprintExchange(calls()[0]);
    expect(JSON.stringify(calls())).not.toContain(USER_TOKEN);
    expect<unknown>(established).toEqual(TIMED_OUT);
  });

  test("Entra's refusal of the on-behalf-of grant is reauthorization-required{refused}", async () => {
    const { http } = scriptedTransport(T1_ANSWER, { status: 400, json: { error: "invalid_grant", error_codes: [50173] } });

    const established = await authorityOver(http).establishDelegation(IDENTITY, REALM_ASSERTION, USER, DELEGATED_GRAPH, liveSignal());

    expect<unknown>(established).toEqual({ ok: false, error: { kind: "reauthorization-required", reason: "refused" } });
  });
});

// ── redeemDelegation ─────────────────────────────────────────────────────────

describe("createAgentIdAuthority — redeemDelegation", () => {
  test("AS-011: T1 from the blueprint, then the refresh as the agent identity with T1; a rotated refresh credential is dropped", async () => {
    const { http, calls } = scriptedTransport(T1_ANSWER, REFRESH_ANSWER);

    const redeemed = await authorityOver(http).redeemDelegation(
      IDENTITY,
      REALM_ASSERTION,
      redactSecret(REFRESH_TOKEN),
      DELEGATED_GRAPH,
      liveSignal(),
    );

    expect(calls()).toHaveLength(2);
    expectBlueprintExchange(calls()[0]);
    expect(calls()[1]?.form).toEqual({
      grant_type: "refresh_token",
      client_id: AGENT_IDENTITY,
      client_assertion_type: JWT_BEARER_CLIENT_ASSERTION,
      client_assertion: T1_TOKEN,
      refresh_token: REFRESH_TOKEN,
      scope: DELEGATED_GRAPH_SCOPE,
    });
    if (!redeemed.ok) throw new Error(`expected a credential, got ${JSON.stringify(redeemed.error)}`);
    expect(revealSecret(redeemed.value.accessToken)).toBe(ACCESS_TOKEN);
    expect(Object.keys(redeemed.value).sort()).toEqual(["accessToken", "expiresInSec"]);
    expect(Bun.inspect(redeemed)).not.toContain(ROTATED_REFRESH);
    expectNoStaticCredential(calls());
  });

  test("a refused blueprint exchange ends the redeem before the refresh credential leaves", async () => {
    const { http, calls } = scriptedTransport({ status: 503, json: {} });

    const redeemed = await authorityOver(http).redeemDelegation(
      IDENTITY,
      REALM_ASSERTION,
      redactSecret(REFRESH_TOKEN),
      DELEGATED_GRAPH,
      liveSignal(),
    );

    expect(calls()).toHaveLength(1);
    expect(JSON.stringify(calls())).not.toContain(REFRESH_TOKEN);
    expect<unknown>(redeemed).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 } } });
  });

  test("an abort after T1 sends no second request: the refresh credential never leaves, and the redeem is unreachable{timeout}", async () => {
    const { http, calls, signal: aborting } = abortingAfterT1();

    const redeemed = await authorityOver(http).redeemDelegation(IDENTITY, REALM_ASSERTION, redactSecret(REFRESH_TOKEN), DELEGATED_GRAPH, aborting);

    expect(calls()).toHaveLength(1);
    expectBlueprintExchange(calls()[0]);
    expect(JSON.stringify(calls())).not.toContain(REFRESH_TOKEN);
    expect<unknown>(redeemed).toEqual(TIMED_OUT);
  });

  test("Entra's refusal of the refresh is reauthorization-required{refused}", async () => {
    const { http } = scriptedTransport(T1_ANSWER, { status: 400, json: { error: "invalid_grant", error_codes: [70043] } });

    const redeemed = await authorityOver(http).redeemDelegation(
      IDENTITY,
      REALM_ASSERTION,
      redactSecret(REFRESH_TOKEN),
      DELEGATED_GRAPH,
      liveSignal(),
    );

    expect<unknown>(redeemed).toEqual({ ok: false, error: { kind: "reauthorization-required", reason: "refused" } });
  });
});
