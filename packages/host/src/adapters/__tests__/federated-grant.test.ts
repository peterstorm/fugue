/**
 * Tests for federated-grant.ts (AD-4, FR-010): the one ordering rule of every
 * Entra grant an agent identity asks for, pinned in one place rather than only
 * through its three callers (the capability authority's app path,
 * establishment's on-behalf-of and the custody cell's refresh redeem).
 *
 *   - the realm mints the assertion for exactly the gated capability, under the
 *     caller's signal, before any Entra grant is asked for;
 *   - a refused assertion is the answer, unchanged, and the grant is never asked
 *     (zero Entra egress);
 *   - a minted assertion is presented to the grant with the gated audience and
 *     the very same signal, and the grant's answer, Ok or Err, is the answer.
 */

import { describe, expect, test } from "bun:test";
import { err, ok, type Result } from "@fuguejs/framework";
import type { AgentClientId } from "../../domain/auth.js";
import type {
  AppAcquisitionFault,
  DelegatedGrantFault,
  FederatedAssertion,
  GatedCapability,
  ResourceAudience,
} from "../../domain/capability-authority-contract.js";
import { gateAdmitted } from "../../domain/capability-gate.js";
import type { RealmAssertionMint } from "../../domain/capability-authority-contract.js";
import type { AdmittedCapability } from "../../domain/run-authority-contract.js";
import { federatedGrant } from "../federated-grant.js";
import { admittedOf, MAIL_SEND } from "./fixtures/capability-authority-kit.js";
import { realmAssertionFor } from "./fixtures/token-request.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const AGENT = "agent-federated" as AgentClientId;

/** MAIL_SEND as gateAdmitted, the GatedCapability brand's one builder, gates it: assigned, at Graph's audience. */
const GATED: GatedCapability = (() => {
  const decision = gateAdmitted(admittedOf(MAIL_SEND), new Set([MAIL_SEND]), undefined);
  if (decision.kind !== "gated") throw new Error("fixture: MAIL_SEND must gate");
  return decision.gated;
})();

/** The realm's assertion for `capability`, through inspectFederatedAssertion, its one builder (fixtures/token-request.ts; the mint is faked). */
const assertionFor = (capability: AdmittedCapability): FederatedAssertion => realmAssertionFor(capability);

type MintCall = { readonly agent: AgentClientId; readonly capability: AdmittedCapability; readonly signal: AbortSignal };
type GrantCall = { readonly assertion: FederatedAssertion; readonly audience: ResourceAudience; readonly signal: AbortSignal };

/** A mint answering `answer`, recording each call and its place in `order`. */
const mintAnswering = (answer: Result<FederatedAssertion, AppAcquisitionFault>, order: string[]) => {
  const calls: MintCall[] = [];
  const mint: RealmAssertionMint = {
    mintFederationAssertion: async (agent, capability, signal) => {
      order.push("realm");
      calls.push({ agent, capability, signal });
      return answer;
    },
  };
  return { mint, calls };
};

/** An Entra grant answering `answer`, recording each call and its place in `order`. */
const grantAnswering = <T, F>(answer: Result<T, F>, order: string[]) => {
  const calls: GrantCall[] = [];
  const grant = async (assertion: FederatedAssertion, audience: ResourceAudience, signal: AbortSignal): Promise<Result<T, F>> => {
    order.push("entra");
    calls.push({ assertion, audience, signal });
    return answer;
  };
  return { grant, calls };
};

const REALM_UNREACHABLE: AppAcquisitionFault = { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } };
const GRANT_MISSING: AppAcquisitionFault = { kind: "grant-missing", grants: [{ kind: "entra-exchange" }] };
const REFUSED: DelegatedGrantFault = { kind: "reauthorization-required", reason: "refused" };

// ── A refused assertion ──────────────────────────────────────────────────────

describe("federatedGrant — a refused assertion ends the grant with zero Entra egress", () => {
  for (const [label, fault] of [
    ["an unreachable realm", REALM_UNREACHABLE],
    ["a grant-missing assertion", GRANT_MISSING],
  ] as const) {
    test(`${label} is the answer, unchanged, and the Entra grant is never asked`, async () => {
      const order: string[] = [];
      const { mint } = mintAnswering(err(fault), order);
      const { grant, calls } = grantAnswering(ok("never"), order);
      expect(await federatedGrant(mint, AGENT, GATED, new AbortController().signal, grant)).toEqual(err(fault));
      expect(calls).toEqual([]);
      expect(order).toEqual(["realm"]);
    });
  }
});

// ── A minted assertion ───────────────────────────────────────────────────────

describe("federatedGrant — the realm mints for exactly the gated capability, then the grant is asked at its audience", () => {
  test("the mint is asked for the agent and the gated capability under the caller's signal, before the grant", async () => {
    const order: string[] = [];
    const signal = new AbortController().signal;
    const { mint, calls } = mintAnswering(ok(assertionFor(GATED.capability)), order);
    const { grant } = grantAnswering(ok("granted"), order);
    await federatedGrant(mint, AGENT, GATED, signal, grant);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agent).toBe(AGENT);
    expect(calls[0]?.capability).toBe(GATED.capability);
    expect(calls[0]?.signal).toBe(signal);
    expect(order).toEqual(["realm", "entra"]);
  });

  test("the grant receives the minted assertion, the gated audience and the very same signal, once", async () => {
    const order: string[] = [];
    const signal = new AbortController().signal;
    const minted = assertionFor(GATED.capability);
    const { mint } = mintAnswering(ok(minted), order);
    const { grant, calls } = grantAnswering(ok("granted"), order);
    await federatedGrant(mint, AGENT, GATED, signal, grant);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.assertion).toBe(minted);
    expect(calls[0]?.audience).toBe(GATED.audience);
    expect(calls[0]?.signal).toBe(signal);
  });

  test("the grant's answer is the answer, an Ok or its own fault", async () => {
    const order: string[] = [];
    const { mint } = mintAnswering(ok(assertionFor(GATED.capability)), order);
    expect(await federatedGrant(mint, AGENT, GATED, new AbortController().signal, grantAnswering(ok("granted"), order).grant)).toEqual(ok("granted"));
    expect(await federatedGrant(mint, AGENT, GATED, new AbortController().signal, grantAnswering(err(REFUSED), order).grant)).toEqual(err(REFUSED));
  });
});
