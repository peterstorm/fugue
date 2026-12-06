/**
 * Tests for entra-app-registration-authority.ts: the fallback model's
 * EntraAgentAuthority, one ordinary Entra app registration per agent client
 * (AD-3, AS-012, FR-011, FR-012).
 *
 * - every grant is one request, as the agent's own app, authenticated with the
 *   agent's realm assertion as its jwt-bearer client_assertion: no blueprint
 *   exchange, no fmi_path, no T1
 * - acquireApp is client_credentials to `<resource>/.default`; establishDelegation
 *   is on-behalf-of for exactly the request's permissions with offline_access,
 *   the user's token (issued to the agent app) riding only as the `assertion`;
 *   redeemDelegation is the refresh for the same permissions (ADR-0106)
 * - the identity ref's app is the client every credential is issued to, and no
 *   body ever carries a client secret or a certificate (FR-012)
 * - every failure is the shared endpoint's classified fault, unchanged: a
 *   delegated grant's refusal is reauthorization-required, the app grant's never
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { DelegatedRequest, EntraAgentAuthority, EntraIdentityRef, ResourceAudience } from "../../domain/capability-authority-contract.js";
import { redactSecret, revealSecret } from "../../domain/redacted-secret.js";
import type { EntraClientId, EntraDirectory, EntraTenantId, TokenEndpointTransport } from "../../domain/run-authority-contract.js";
import { createAppRegistrationAuthority } from "../entra-app-registration-authority.js";
import { entraIdentityOf } from "./fixtures/capability-authority-kit.js";
import { grantCarrying } from "./fixtures/delegation-deployment.js";
import { collectLogs } from "./fixtures/log-capture.js";
import { liveSignal, scriptedTransport } from "./fixtures/scripted-transport.js";
import { permissionsOf, REALM_ASSERTION, REALM_JWT } from "./fixtures/token-request.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The configuration parser mints the tenant, app and audience brands; the casts
// stand in for its output, of which the adapter reads only the ids and the
// audience. The identity is branded by the kit, the realm assertion built by
// inspectFederatedAssertion (fixtures/token-request.ts) and the user's grant by
// both admission passes (fixtures/delegation-deployment.ts).
const TENANT = "7c6b5a49-3827-4165-a4b3-c2d1e0f9a8b7" as EntraTenantId;
const AGENT_APP = "9e8d7c6b-0000-4000-8000-0000000000aa" as EntraClientId;
const ENDPOINT = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;

const directory: Extract<EntraDirectory, { readonly model: "app-registration" }> = {
  model: "app-registration",
  tenant: TENANT,
  agents: new Map(),
};

const appRef = (identity: EntraClientId): EntraIdentityRef => entraIdentityOf(identity, { kind: "app-registration" }, TENANT);

const dataverse = "https://org.crm.dynamics.com" as ResourceAudience;
/** The delegated grants ask Dataverse for exactly user_impersonation, never `.default` (ADR-0106). */
const delegatedDataverse: DelegatedRequest = { audience: dataverse, permissions: permissionsOf("user_impersonation") };
const userJwt = "user-token-issued-to-agent-app-sentinel-11ef";
const user = grantCarrying(userJwt);
const storedRefresh = "stored-refresh-sentinel-5a5a";

const clientAuthenticationAs = (app: EntraClientId) => ({
  client_id: app,
  client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
  client_assertion: REALM_JWT,
});

/** The three grants, each with the one request it must make as `app` and a 2xx it reads. */
const GRANTS = {
  acquireApp: {
    invoke: (authority: EntraAgentAuthority, ref: EntraIdentityRef) =>
      authority.acquireApp(ref, REALM_ASSERTION, dataverse, liveSignal()),
    form: (app: EntraClientId) => ({
      grant_type: "client_credentials",
      ...clientAuthenticationAs(app),
      scope: "https://org.crm.dynamics.com/.default",
    }),
    answer: { access_token: "app-access-sentinel-c3", expires_in: 3000 },
  },
  establishDelegation: {
    invoke: (authority: EntraAgentAuthority, ref: EntraIdentityRef) =>
      authority.establishDelegation(ref, REALM_ASSERTION, user, delegatedDataverse, liveSignal()),
    form: (app: EntraClientId) => ({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ...clientAuthenticationAs(app),
      assertion: userJwt,
      requested_token_use: "on_behalf_of",
      scope: "https://org.crm.dynamics.com/user_impersonation offline_access",
    }),
    answer: { access_token: "obo-access-sentinel-d4", expires_in: 3000, refresh_token: "obo-refresh-sentinel-e5" },
  },
  redeemDelegation: {
    invoke: (authority: EntraAgentAuthority, ref: EntraIdentityRef) =>
      authority.redeemDelegation(ref, REALM_ASSERTION, redactSecret(storedRefresh), delegatedDataverse, liveSignal()),
    form: (app: EntraClientId) => ({
      grant_type: "refresh_token",
      ...clientAuthenticationAs(app),
      refresh_token: storedRefresh,
      scope: "https://org.crm.dynamics.com/user_impersonation",
    }),
    answer: { access_token: "redeem-access-sentinel-f6", expires_in: 3000, refresh_token: "rotated-sentinel-a7" },
  },
} as const;

type GrantName = keyof typeof GRANTS;
const GRANT_NAMES = Object.keys(GRANTS) as readonly GrantName[];

const authorityOver = (http: TokenEndpointTransport): EntraAgentAuthority =>
  createAppRegistrationAuthority({ directory, endpoint: { http, logger: collectLogs().logger } });

// ── Every grant: one request, as the agent's own app, with the realm assertion ──

describe("createAppRegistrationAuthority — one request per grant, as the agent's app", () => {
  for (const name of GRANT_NAMES) {
    test(`AS-012: ${name} makes exactly one request, as the agent app, with the realm assertion and no fmi_path`, async () => {
      const grant = GRANTS[name];
      const { http, calls } = scriptedTransport({ status: 200, json: grant.answer });

      const result = await grant.invoke(authorityOver(http), appRef(AGENT_APP));

      expect(result.ok).toBe(true);
      expect(calls()).toEqual([{ url: ENDPOINT, form: grant.form(AGENT_APP) }]);
    });
  }

  test("FR-012: no grant ever presents a client secret, a certificate, or the user's token as client authentication", async () => {
    const app = fc.uuid({ version: 4 }).map((value) => value as EntraClientId);
    await fc.assert(
      fc.asyncProperty(app, fc.constantFrom(...GRANT_NAMES), async (agentApp, name) => {
        const { http, calls } = scriptedTransport({ status: 200, json: GRANTS[name].answer });

        await GRANTS[name].invoke(authorityOver(http), appRef(agentApp));

        expect(calls()).toHaveLength(1);
        const form = calls()[0]?.form ?? {};
        expect(form.client_id).toBe(agentApp);
        expect(form.client_assertion).toBe(REALM_JWT);
        expect(Object.keys(form).filter((key) => key.includes("secret") || key.includes("certificate"))).toEqual([]);
      }),
      { numRuns: 60 },
    );
  });
});

// ── What each grant returns ──────────────────────────────────────────────────

describe("createAppRegistrationAuthority — the credentials each grant returns", () => {
  test("acquireApp returns the agent app's access credential", async () => {
    const { http } = scriptedTransport({ status: 200, json: GRANTS.acquireApp.answer });

    const acquired = await GRANTS.acquireApp.invoke(authorityOver(http), appRef(AGENT_APP));

    if (!acquired.ok) throw new Error(`expected a credential, got ${JSON.stringify(acquired.error)}`);
    expect(revealSecret(acquired.value.accessToken)).toBe("app-access-sentinel-c3");
    expect<number>(acquired.value.expiresInSec).toBe(3000);
  });

  test("establishDelegation returns the first access credential and the refresh credential custody seals", async () => {
    const { http } = scriptedTransport({ status: 200, json: GRANTS.establishDelegation.answer });

    const established = await GRANTS.establishDelegation.invoke(authorityOver(http), appRef(AGENT_APP));

    if (!established.ok) throw new Error(`expected an establishment, got ${JSON.stringify(established.error)}`);
    expect(revealSecret(established.value.access.accessToken)).toBe("obo-access-sentinel-d4");
    expect(revealSecret(established.value.refresh)).toBe("obo-refresh-sentinel-e5");
  });

  test("an on-behalf-of 2xx without a refresh credential is unconfigured{offline_access, rejected}", async () => {
    const { http } = scriptedTransport({ status: 200, json: { access_token: "obo-access-sentinel-d4", expires_in: 3000 } });

    const established = await GRANTS.establishDelegation.invoke(authorityOver(http), appRef(AGENT_APP));

    expect<unknown>(established).toEqual({ ok: false, error: { kind: "unconfigured", why: "rejected", keys: ["offline_access"] } });
  });

  test("redeemDelegation returns the access credential only; a rotated refresh credential is dropped unread", async () => {
    const { http } = scriptedTransport({ status: 200, json: GRANTS.redeemDelegation.answer });

    const redeemed = await GRANTS.redeemDelegation.invoke(authorityOver(http), appRef(AGENT_APP));

    if (!redeemed.ok) throw new Error(`expected a credential, got ${JSON.stringify(redeemed.error)}`);
    expect(revealSecret(redeemed.value.accessToken)).toBe("redeem-access-sentinel-f6");
    expect(Object.keys(redeemed.value).sort()).toEqual(["accessToken", "expiresInSec"]);
    expect(Bun.inspect(redeemed)).not.toContain("rotated-sentinel-a7");
  });
});

// ── Failures ─────────────────────────────────────────────────────────────────

describe("createAppRegistrationAuthority — failures are the classified faults", () => {
  test("Entra refusing the federated assertion's issuer is federation-rejected{issuer} on every grant", async () => {
    for (const name of GRANT_NAMES) {
      const { http } = scriptedTransport({ status: 401, json: { error: "invalid_client", error_codes: [700211] } });

      const result = await GRANTS[name].invoke(authorityOver(http), appRef(AGENT_APP));

      expect<unknown>(result).toEqual({ ok: false, error: { kind: "federation-rejected", reason: "issuer", aadsts: 700211 } });
    }
  });

  test("a refused delegated grant is reauthorization-required{refused}; the same refusal of the app grant never is", async () => {
    const refused = { status: 400, json: { error: "invalid_grant" } };
    const outcomeOf = async (name: GrantName): Promise<string> => {
      const { http } = scriptedTransport(refused);
      const result = await GRANTS[name].invoke(authorityOver(http), appRef(AGENT_APP));
      return result.ok ? "ok" : result.error.kind;
    };
    const outcomes: Readonly<Record<GrantName, string>> = {
      acquireApp: await outcomeOf("acquireApp"),
      establishDelegation: await outcomeOf("establishDelegation"),
      redeemDelegation: await outcomeOf("redeemDelegation"),
    };

    expect(outcomes.establishDelegation).toBe("reauthorization-required");
    expect(outcomes.redeemDelegation).toBe("reauthorization-required");
    expect(outcomes.acquireApp).not.toBe("reauthorization-required");
  });

  test("a 503 is unreachable{entra, status 503}", async () => {
    const { http } = scriptedTransport({ status: 503, json: {} });

    const acquired = await GRANTS.acquireApp.invoke(authorityOver(http), appRef(AGENT_APP));

    expect<unknown>(acquired).toEqual({ ok: false, error: { kind: "unreachable", hop: "entra", cause: { kind: "status", status: 503 } } });
  });
});
