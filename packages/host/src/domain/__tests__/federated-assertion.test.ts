/**
 * Tests for federated-assertion.ts: inspectFederatedAssertion, the pure check
 * that a realm assertion carries the Entra-exchange audience and both grants
 * before any Entra egress (AD-4, AS-003, FR-001, FR-022).
 *
 * - accepted iff `aud` ∋ api://AzureADTokenExchange, `scope` ∋ entra-exchange
 *   and `scope` ∋ the capability (scope tokens matched exactly, aud a string or
 *   an array)
 * - refused naming every missing grant, entra-exchange first; an absent
 *   exchange audience is the missing entra-exchange grant
 * - an undecodable assertion proves neither grant
 * - the accepted assertion holds the token redacted; no refusal carries it
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { base64url } from "../base64url.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../capability-catalog.js";
import type { FederationGrant } from "../capability-authority-contract.js";
import { inspectFederatedAssertion } from "../federated-assertion.js";
import { revealSecret } from "../redacted-secret.js";
import type { AdmittedCapability } from "../run-authority-contract.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** An admitted capability built the way production builds one: through the parsed catalog. */
const admitted = (name: string): AdmittedCapability => {
  const catalog = parseCapabilityCatalog({ [name]: { authority: "app", resource: "graph" } });
  const scope = catalog.ok ? catalog.value.get(name) : undefined;
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  return admittedCapabilityOf(scope);
};

const EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";
const MAIL_SEND = admitted("msgraph:mail.send");

const segment = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));
/** A compact JWT over the given claims; the signature is opaque to inspection (our own endpoint over TLS). */
const jwtOf = (claims: unknown): string => `${segment({ alg: "RS256", typ: "JWT" })}.${segment(claims)}.c2lnbmF0dXJl`;

const ENTRA_EXCHANGE: FederationGrant = { kind: "entra-exchange" };
const capabilityGrant = (capability: AdmittedCapability): FederationGrant => ({ kind: "capability", capability });

const refusedWith = (grants: readonly FederationGrant[]) => ({ ok: false, error: { kind: "grant-missing", grants } });

// ── Examples ─────────────────────────────────────────────────────────────────

describe("inspectFederatedAssertion — examples", () => {
  test("an assertion with the exchange audience and both grants is accepted for that capability, its token redacted", () => {
    const jwt = jwtOf({ aud: [EXCHANGE_AUDIENCE, "account"], scope: "entra-exchange msgraph:mail.send", sub: "svc" });
    const inspected = inspectFederatedAssertion(jwt, MAIL_SEND);
    if (!inspected.ok) throw new Error(`expected acceptance, got ${JSON.stringify(inspected.error)}`);
    expect(inspected.value.capability).toBe(MAIL_SEND);
    expect(revealSecret(inspected.value.token)).toBe(jwt);
    expect(JSON.stringify(inspected.value)).not.toContain(jwt);
    expect(String(inspected.value.token)).toBe("[redacted]");
    expect(Bun.inspect(inspected.value)).not.toContain(jwt);
  });

  test("a string aud equal to the exchange audience is accepted", () => {
    const jwt = jwtOf({ aud: EXCHANGE_AUDIENCE, scope: "msgraph:mail.send entra-exchange" });
    expect(inspectFederatedAssertion(jwt, MAIL_SEND).ok).toBe(true);
  });

  test("AS-003: no exchange audience and no entra-exchange scope → grant-missing naming entra-exchange", () => {
    expect<unknown>(inspectFederatedAssertion(jwtOf({ aud: ["account"], scope: "msgraph:mail.send" }), MAIL_SEND)).toEqual(
      refusedWith([ENTRA_EXCHANGE]),
    );
  });

  test("an absent exchange audience is the missing entra-exchange grant, even with the entra-exchange scope", () => {
    expect<unknown>(
      inspectFederatedAssertion(jwtOf({ aud: "account", scope: "entra-exchange msgraph:mail.send" }), MAIL_SEND),
    ).toEqual(refusedWith([ENTRA_EXCHANGE]));
  });

  test("the exchange audience without the entra-exchange scope is the missing entra-exchange grant", () => {
    expect<unknown>(
      inspectFederatedAssertion(jwtOf({ aud: [EXCHANGE_AUDIENCE], scope: "msgraph:mail.send" }), MAIL_SEND),
    ).toEqual(refusedWith([ENTRA_EXCHANGE]));
  });

  test("AS-003: no capability grant → grant-missing naming the capability", () => {
    expect<unknown>(
      inspectFederatedAssertion(jwtOf({ aud: [EXCHANGE_AUDIENCE], scope: "entra-exchange" }), MAIL_SEND),
    ).toEqual(refusedWith([capabilityGrant(MAIL_SEND)]));
  });

  test("neither grant → both named, entra-exchange first", () => {
    expect<unknown>(inspectFederatedAssertion(jwtOf({ aud: ["account"] }), MAIL_SEND)).toEqual(
      refusedWith([ENTRA_EXCHANGE, capabilityGrant(MAIL_SEND)]),
    );
  });

  test("scope tokens match exactly: a prefix, a suffix or another capability is not the grant", () => {
    const jwt = jwtOf({ aud: [EXCHANGE_AUDIENCE], scope: "entra-exchange-x msgraph:mail.sendX msgraph:mail msgraph:sites.read" });
    expect<unknown>(inspectFederatedAssertion(jwt, MAIL_SEND)).toEqual(
      refusedWith([ENTRA_EXCHANGE, capabilityGrant(MAIL_SEND)]),
    );
  });

  test("the aud match is exact: a case variant or a prefixed audience is not the exchange audience", () => {
    for (const aud of ["api://azureadtokenexchange", `${EXCHANGE_AUDIENCE}/`, `x${EXCHANGE_AUDIENCE}`]) {
      expect<unknown>(
        inspectFederatedAssertion(jwtOf({ aud: [aud], scope: "entra-exchange msgraph:mail.send" }), MAIL_SEND),
      ).toEqual(refusedWith([ENTRA_EXCHANGE]));
    }
  });

  test("claims of the wrong type prove nothing: a non-string scope, a non-string aud element", () => {
    expect<unknown>(
      inspectFederatedAssertion(jwtOf({ aud: [42, { a: EXCHANGE_AUDIENCE }], scope: ["entra-exchange", "msgraph:mail.send"] }), MAIL_SEND),
    ).toEqual(refusedWith([ENTRA_EXCHANGE, capabilityGrant(MAIL_SEND)]));
  });

  test.each([
    ["an empty string", ""],
    ["two segments", `${segment({ alg: "RS256" })}.${segment({ aud: EXCHANGE_AUDIENCE })}`],
    ["four segments", `${jwtOf({ aud: EXCHANGE_AUDIENCE, scope: "entra-exchange msgraph:mail.send" })}.x`],
    ["an empty payload segment", `${segment({ alg: "RS256" })}..c2ln`],
    ["a payload outside the base64url alphabet", `${segment({ alg: "RS256" })}.e30+/=.c2ln`],
    ["an impossible base64url length", `${segment({ alg: "RS256" })}.abcde.c2ln`],
    ["a payload that is not JSON", `${segment({ alg: "RS256" })}.${base64url(new TextEncoder().encode("not json"))}.c2ln`],
    ["a JSON array payload", `${segment({ alg: "RS256" })}.${segment(["entra-exchange", "msgraph:mail.send"])}.c2ln`],
    ["a JSON null payload", `${segment({ alg: "RS256" })}.${segment(null)}.c2ln`],
    ["a JSON string payload", `${segment({ alg: "RS256" })}.${segment("entra-exchange msgraph:mail.send")}.c2ln`],
  ])("an undecodable assertion (%s) proves neither grant", (_label, jwt) => {
    expect<unknown>(inspectFederatedAssertion(jwt, MAIL_SEND)).toEqual(
      refusedWith([ENTRA_EXCHANGE, capabilityGrant(MAIL_SEND)]),
    );
  });
});

// ── Properties ───────────────────────────────────────────────────────────────

const capabilityArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}:[A-Za-z0-9][A-Za-z0-9._-]{0,10}$/).map(admitted);
const noiseToken = fc.stringMatching(/^[a-z][a-z0-9:._-]{0,12}$/);

describe("inspectFederatedAssertion — properties", () => {
  test("accepted iff the exchange audience, the entra-exchange scope and the capability scope are all present; refused naming exactly the missing grants", () => {
    fc.assert(
      fc.property(
        capabilityArb,
        fc.record({ audience: fc.boolean(), exchangeScope: fc.boolean(), capabilityScope: fc.boolean(), audAsString: fc.boolean() }),
        fc.array(noiseToken, { maxLength: 3 }),
        (capability, present, noise) => {
          const otherNoise = noise.filter((token) => token !== "entra-exchange" && token !== capability.name);
          const scope = [
            ...otherNoise,
            ...(present.exchangeScope ? ["entra-exchange"] : []),
            ...(present.capabilityScope ? [capability.name] : []),
          ];
          const audiences = present.audience ? ["account", EXCHANGE_AUDIENCE] : ["account"];
          const aud = present.audAsString ? (present.audience ? EXCHANGE_AUDIENCE : "account") : audiences;
          const jwt = jwtOf({ aud, scope: scope.join(" ") });
          const missing: FederationGrant[] = [
            ...(present.audience && present.exchangeScope ? [] : [ENTRA_EXCHANGE]),
            ...(present.capabilityScope ? [] : [capabilityGrant(capability)]),
          ];
          const inspected = inspectFederatedAssertion(jwt, capability);
          if (missing.length === 0) {
            expect(inspected.ok).toBe(true);
            if (inspected.ok) expect(inspected.value.capability).toBe(capability);
          } else {
            expect<unknown>(inspected).toEqual(refusedWith(missing));
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("total over arbitrary text: inspection never throws, and a refusal never carries the presented token", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 32, maxLength: 120 }), capabilityArb, (jwt, capability) => {
        const inspected = inspectFederatedAssertion(jwt, capability);
        if (!inspected.ok) expect(JSON.stringify(inspected.error)).not.toContain(jwt);
      }),
    );
  });
});
