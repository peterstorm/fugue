/**
 * Direct tests of the SHIPPED dark mint path, `unwired-mint-path.ts`.
 *
 * The wiring selects it when the combined mint-leg decision is dark (either
 * leg, AD-11): the realm assertion mint, the Entra agent authority and the
 * Entra identity resolver, built together from the one decision's `missing`.
 * Every operation answers the same `unconfigured{why: "absent"}` naming the
 * missing keys, with no transport to reach, so a dark leg makes zero realm and
 * Entra egress: never a silent success, never a token, and never an app
 * fallback for a delegated grant (FR-010).
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { createUnwiredMintPath, type MintPath } from "../unwired-mint-path.js";
import { entraIdentityOf } from "./fixtures/capability-authority-kit.js";
import { grantCarrying } from "./fixtures/delegation-deployment.js";
import { liveSignal } from "./fixtures/scripted-transport.js";
import { ADMITTED_MAIL_SEND, DELEGATED_GRAPH, GRAPH, REALM_ASSERTION } from "./fixtures/token-request.js";
import type { AgentClientId } from "../../domain/auth.js";
import { mintLegsOf, planAuthorityLegs } from "../../domain/authority-legs.js";
import { hostConfigOf, unwrap } from "../../domain/__tests__/fixtures.js";
import type { IdentityLegKey } from "../../domain/capability-authority-contract.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { NonEmptyArray } from "../../domain/run-authority-contract.js";

// agentClientIdForDag mints this brand at admission; the dark path never reads it.
const AGENT = "fugue-agent-mail" as AgentClientId;
// The kit brands the identity and both admission passes build the grant; the dark path reads neither, which is the point.
const IDENTITY = entraIdentityOf("1a2b3c4d-0000-4000-8000-000000000002", { kind: "agent-id", blueprint: "1a2b3c4d-0000-4000-8000-000000000001" });
const USER = grantCarrying("user-token");

const OPERATIONS = ["mintFederationAssertion", "acquireApp", "establishDelegation", "redeemDelegation", "identityOf"] as const;
type Operation = (typeof OPERATIONS)[number];

/** Every operation of the dark path, each answered once, under its own name. */
const answersOf = async (path: MintPath): Promise<Readonly<Record<Operation, unknown>>> => ({
  mintFederationAssertion: await path.mint.mintFederationAssertion(AGENT, ADMITTED_MAIL_SEND, liveSignal()),
  acquireApp: await path.entra.acquireApp(IDENTITY, REALM_ASSERTION, GRAPH, liveSignal()),
  establishDelegation: await path.entra.establishDelegation(IDENTITY, REALM_ASSERTION, USER, DELEGATED_GRAPH, liveSignal()),
  redeemDelegation: await path.entra.redeemDelegation(IDENTITY, REALM_ASSERTION, redactSecret("refresh"), DELEGATED_GRAPH, liveSignal()),
  identityOf: path.identityOf(AGENT),
});

const absent = (keys: readonly IdentityLegKey[]) => ({ ok: false, error: { kind: "unconfigured", why: "absent", keys } });

/** Each operation's expected answer, by name: the one fault naming exactly `keys`. A literal, so the record type checks every operation is answered. */
const eachAbsent = (keys: readonly IdentityLegKey[]): Readonly<Record<Operation, unknown>> => {
  const fault = absent(keys);
  return { mintFederationAssertion: fault, acquireApp: fault, establishDelegation: fault, redeemDelegation: fault, identityOf: fault };
};

const LEG_KEYS: NonEmptyArray<IdentityLegKey> = [
  "KEYCLOAK_AGENT_CLIENT_CREDENTIALS",
  "KEYCLOAK_TOKEN_URL",
  "ENTRA_TENANT_ID",
  "ENTRA_AGENT_IDENTITIES",
  "DELEGATED_CUSTODY_KEYS",
  "DELEGATED_CLIENT_APPS",
  "DELEGATED_SCOPE",
];

const missingKeys: fc.Arbitrary<NonEmptyArray<IdentityLegKey>> = fc
  .uniqueArray(fc.constantFrom(...LEG_KEYS), { minLength: 1 })
  .map(([first, ...rest]) => {
    if (first === undefined) throw new Error("fixture: minLength 1");
    return [first, ...rest];
  });

describe("createUnwiredMintPath — a dark mint leg fails every operation closed unconfigured{absent}", () => {
  it("AS-003/AS-011/AS-012: the mint, every Entra grant and the identity resolver name every missing key of the dark legs", async () => {
    const missing: NonEmptyArray<IdentityLegKey> = ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS", "ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"];
    expect(await answersOf(createUnwiredMintPath(missing))).toEqual(eachAbsent(missing));
  });

  it("property: whatever keys the wiring passes, all five operations answer the same fault naming exactly those keys", async () => {
    await fc.assert(
      fc.asyncProperty(missingKeys, async (missing) => {
        expect(await answersOf(createUnwiredMintPath(missing))).toEqual(eachAbsent(missing));
      }),
    );
  });

  it("#73: credentials with no token endpoint answer every operation naming KEYCLOAK_TOKEN_URL, never the credentials that are set", async () => {
    const legs = unwrap(planAuthorityLegs(hostConfigOf({ KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [AGENT]: { clientId: "kc", clientSecret: "s" } }) }), undefined));
    const mint = mintLegsOf(legs);
    if (mint.kind !== "dark") throw new Error("expected a dark mint decision");
    expect(await answersOf(createUnwiredMintPath(mint.missing))).toEqual(eachAbsent(["KEYCLOAK_TOKEN_URL", "ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"]));
  });

  it("establishDelegation and redeemDelegation are never answered with app authority (FR-010)", async () => {
    const path = createUnwiredMintPath(["ENTRA_TENANT_ID"]);
    const established = await path.entra.establishDelegation(IDENTITY, REALM_ASSERTION, USER, DELEGATED_GRAPH, liveSignal());
    const redeemed = await path.entra.redeemDelegation(IDENTITY, REALM_ASSERTION, redactSecret("refresh"), DELEGATED_GRAPH, liveSignal());
    expect(established.ok).toBe(false);
    expect(redeemed.ok).toBe(false);
  });

  it("FR-003: the mint exposes only the federation-assertion mint, and the authority exactly the port's three grants", () => {
    const path = createUnwiredMintPath(["ENTRA_TENANT_ID"]);
    expect(Object.keys(path).sort()).toEqual(["entra", "identityOf", "mint"]);
    expect(Object.keys(path.mint)).toEqual(["mintFederationAssertion"]);
    expect(Object.keys(path.entra).sort()).toEqual(["acquireApp", "establishDelegation", "redeemDelegation"]);
  });
});
