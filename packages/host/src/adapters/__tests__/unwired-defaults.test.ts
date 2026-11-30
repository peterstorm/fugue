/**
 * Direct tests of the SHIPPED unwired defaults (review gap, 3/10):
 * `unwired-token-endpoint.ts`, `unwired-entra-wif.ts`,
 * `unwired-realm-assertion-mint.ts` and `unwired-entra-agent-authority.ts`.
 *
 * The unwired realm assertion mint and the unwired Entra agent authority are
 * the redesigned mint path's stand-ins, selected together by the wiring when
 * the combined mint-leg decision is dark (either leg, AD-11): every method
 * answers `unconfigured{why: "absent"}` naming the missing keys, with no
 * transport to reach, so a dark leg makes zero realm and Entra egress.
 *
 * These are the fail-closed stand-ins the host boots with until the live
 * Keycloak/Entra adapters are wired. The contract under test: every method
 * surfaces a RETRIABLE `infra-unreachable` (a transient "we never reached an
 * answer") tagged with the operation ROLE + host hop that was attempted — never
 * a `policy-refusal` (a settled "no"), never a silent success, and never a
 * token. The audit trail must pinpoint the unwired hop from the error alone.
 *
 * The unwired Graph transport is the matching last line of defense: if it were
 * ever reached it answers 503 (→ `infra-unreachable` via the response mapping)
 * rather than performing a live `fetch` — preserving the zero-uncontrolled-
 * egress posture of the unwired host.
 */

import { describe, it, expect } from "bun:test";
import { createUnwiredTokenEndpoint } from "../unwired-token-endpoint.js";
import { createUnwiredEntraWifExchange, createUnwiredGraphHttp } from "../unwired-entra-wif.js";
import { createUnwiredRealmAssertionMint } from "../unwired-realm-assertion-mint.js";
import { createUnwiredEntraAgentAuthority } from "../unwired-entra-agent-authority.js";
import { agentClientIdFromFrameworkOrigin } from "../../domain/auth.js";
import type {
  EntraIdentityRef,
  FederatedAssertion,
  ResourceAudience,
} from "../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { parseScope, type DownstreamScope } from "../../domain/capability-scope.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { AdmittedCapability, VerifiedDelegationGrant } from "../../domain/run-authority-contract.js";

const mailScope = (): DownstreamScope => {
  const r = parseScope("msgraph:mail.send");
  if (r === undefined) throw new Error("parse failed");
  return r;
};

describe("unwired-token-endpoint — every method fails closed with a hop-tagged infra-unreachable", () => {
  it("mintClientCredentials → err infra-unreachable with operation 'mint' / hop 'client-credentials'", async () => {
    const endpoint = createUnwiredTokenEndpoint();

    const r = await endpoint.mintClientCredentials({
      agentClientId: "fugue-agent-mail",
      scope: mailScope(),
      audience: "https://graph.microsoft.com",
    });

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected err — an unwired endpoint must never mint");
    expect(r.error.kind).toBe("infra-unreachable");
    if (r.error.kind === "infra-unreachable") {
      expect(r.error.operation).toBe("mint");
      expect(r.error.hop).toBe("client-credentials");
      expect(r.error.message).toContain("not wired");
    }
  });

  it("exposes ONLY the client_credentials mint — no RFC 8693 user exchange method (INV-1, FR-003)", () => {
    const endpoint = createUnwiredTokenEndpoint();

    expect(Object.keys(endpoint)).toEqual(["mintClientCredentials"]);
    expect("exchangeV2" in endpoint).toBe(false);
  });
});

describe("unwired-entra-wif — the WIF hop fails closed with operation 'federation' / hop 'entra-wif'", () => {
  it("exchange → err infra-unreachable, never a token (SC-011 holds trivially: no credential exists)", async () => {
    const wif = createUnwiredEntraWifExchange();

    const r = await wif.exchange({
      clientAssertion: "keycloak-sa-token",
      scope: mailScope(),
      audience: "https://graph.microsoft.com",
    });

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected err — an unwired WIF must never mint an app-only token");
    expect(r.error.kind).toBe("infra-unreachable");
    if (r.error.kind === "infra-unreachable") {
      expect(r.error.operation).toBe("federation");
      expect(r.error.hop).toBe("entra-wif");
      expect(r.error.message).toContain("not wired");
    }
  });
});

describe("unwired-realm-assertion-mint — a dark mint leg fails closed unconfigured{absent}, with zero egress", () => {
  const capability = (): AdmittedCapability => {
    const catalog = parseCapabilityCatalog({ "msgraph:mail.send": { authority: "app", resource: "graph" } });
    const scope = catalog.ok ? catalog.value.get("msgraph:mail.send") : undefined;
    if (scope === undefined) throw new Error("fixture: catalog parse failed");
    return admittedCapabilityOf(scope);
  };
  const agent = agentClientIdFromFrameworkOrigin("fugue-agent-mail");

  it("AS-003: mintFederationAssertion → err unconfigured{why: absent} naming every missing key of the dark legs", async () => {
    const mint = createUnwiredRealmAssertionMint(["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"]);

    const r = await mint.mintFederationAssertion(agent, capability(), new AbortController().signal);

    expect(r).toEqual({
      ok: false,
      error: { kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] },
    });
  });

  it("names exactly the keys the wiring passed, a dark Keycloak leg included", async () => {
    const mint = createUnwiredRealmAssertionMint(["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"]);

    const r = await mint.mintFederationAssertion(agent, capability(), new AbortController().signal);

    expect(r).toEqual({ ok: false, error: { kind: "unconfigured", why: "absent", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] } });
  });

  it("FR-003: exposes only the federation-assertion mint — no token exchange method", () => {
    const mint = createUnwiredRealmAssertionMint(["ENTRA_TENANT_ID"]);

    expect(Object.keys(mint)).toEqual(["mintFederationAssertion"]);
  });
});

describe("unwired-entra-agent-authority — a dark mint leg fails every Entra grant closed unconfigured{absent}, with zero egress", () => {
  // The resolver, gateAdmitted, the inspection and admission mint these brands;
  // the unwired authority reads none of them, which is the point.
  const identity = { model: "agent-id", tenant: "t", blueprint: "b", identity: "i" } as unknown as EntraIdentityRef;
  const assertion = { token: redactSecret("realm-assertion"), capability: {} } as unknown as FederatedAssertion;
  const resource = "https://graph.microsoft.com" as ResourceAudience;
  const user = { token: redactSecret("user-token"), claims: {} } as unknown as VerifiedDelegationGrant;
  const signal = (): AbortSignal => new AbortController().signal;
  const missing = ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] as const;
  const absent = { ok: false, error: { kind: "unconfigured", why: "absent", keys: missing } };

  it("AS-011/AS-012: acquireApp → err unconfigured{why: absent} naming every missing key of the dark legs", async () => {
    const entra = createUnwiredEntraAgentAuthority(missing);

    expect<unknown>(await entra.acquireApp(identity, assertion, resource, signal())).toEqual(absent);
  });

  it("establishDelegation → the same unconfigured{why: absent}, never a delegation and never an app fallback", async () => {
    const entra = createUnwiredEntraAgentAuthority(missing);

    expect<unknown>(await entra.establishDelegation(identity, assertion, user, resource, signal())).toEqual(absent);
  });

  it("redeemDelegation → the same unconfigured{why: absent}", async () => {
    const entra = createUnwiredEntraAgentAuthority(missing);

    expect<unknown>(await entra.redeemDelegation(identity, assertion, redactSecret("refresh"), resource, signal())).toEqual(absent);
  });

  it("names exactly the keys the wiring passed", async () => {
    const entra = createUnwiredEntraAgentAuthority(["ENTRA_TENANT_ID"]);

    expect<unknown>(await entra.acquireApp(identity, assertion, resource, signal())).toEqual({
      ok: false,
      error: { kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID"] },
    });
  });

  it("exposes exactly the port's three grants", () => {
    const entra = createUnwiredEntraAgentAuthority(missing);

    expect(Object.keys(entra).sort()).toEqual(["acquireApp", "establishDelegation", "redeemDelegation"]);
  });
});

describe("unwired-graph-http — the transport answers 503, never a live fetch", () => {
  it("request → status 503 with an 'unwired' error body (zero uncontrolled egress)", async () => {
    const graphHttp = createUnwiredGraphHttp();

    const res = await graphHttp.request({
      method: "GET",
      url: "https://graph.microsoft.com/v1.0/sites/root",
      bearer: "should-never-matter",
    });

    expect(res.status).toBe(503);
    const error = res.json.error as Record<string, unknown> | undefined;
    expect(error?.code).toBe("unwired");
  });
});
