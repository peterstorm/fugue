/**
 * Direct tests of the SHIPPED unwired defaults:
 * `unwired-realm-assertion-mint.ts` and `unwired-entra-agent-authority.ts`.
 *
 * The unwired realm assertion mint and the unwired Entra agent authority are
 * the mint path's stand-ins, selected together by the wiring when the combined
 * mint-leg decision is dark (either leg, AD-11): every method answers
 * `unconfigured{why: "absent"}` naming the missing keys, with no transport to
 * reach, so a dark leg makes zero realm and Entra egress — never a silent
 * success and never a token.
 */

import { describe, it, expect } from "bun:test";
import { createUnwiredRealmAssertionMint } from "../unwired-realm-assertion-mint.js";
import { createUnwiredEntraAgentAuthority } from "../unwired-entra-agent-authority.js";
import type { AgentClientId } from "../../domain/auth.js";
import type {
  EntraIdentityRef,
  FederatedAssertion,
  ResourceAudience,
} from "../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../domain/capability-catalog.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { AdmittedCapability, VerifiedDelegationGrant } from "../../domain/run-authority-contract.js";

describe("unwired-realm-assertion-mint — a dark mint leg fails closed unconfigured{absent}, with zero egress", () => {
  const capability = (): AdmittedCapability => {
    const catalog = parseCapabilityCatalog({ "msgraph:mail.send": { authority: "app", resource: "graph" } });
    const scope = catalog.ok ? catalog.value.get("msgraph:mail.send") : undefined;
    if (scope === undefined) throw new Error("fixture: catalog parse failed");
    return admittedCapabilityOf(scope);
  };
  // agentClientIdForDag mints this brand at admission; the unwired mint never reads it.
  const agent = "fugue-agent-mail" as AgentClientId;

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
