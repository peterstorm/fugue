/**
 * Tests for entra-user-token.ts: the pure Entra user-token claim validation
 * (AD-7, FR-008, AS-023, AS-040) and the one derivation of the Entra v2.0
 * issuer and signing-key URL.
 *
 * - issuerFor / jwksUriFor are the one derivation of the tenant's issuer and keys
 * - every refusal reason, with its edge cases (client: azp absent or outside the
 *   allowlist; scope: matched as a whole space-separated token, never a substring)
 * - the 60 s skew on exp and nbf, at the boundary
 * - property: validation accepts iff every constraint holds, and otherwise the
 *   reason is the first failing check in AD-7's order
 * - no refusal carries a claim value
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { issuerFor, jwksUriFor, validateEntraUserTokenClaims } from "../entra-user-token.js";
import { epochMsOf } from "../duration.js";
import type {
  ClaimRefusal,
  DelegatedTokenExpectation,
  DelegatedTokenInvalidReason,
} from "../run-authority-contract.js";
import type { EpochMs, NonEmptyArray } from "../primitives.js";
import { delegatedTokenExpectation, entraClient, entraTenant } from "./fixtures.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// Each Entra id is minted through its parser (fixtures.ts), so it holds the
// GUID grammar and the lowercase spelling every production value holds.
const TENANT = entraTenant("1111abcd-1111-4111-8111-111111111111");
const FOREIGN_TENANT = "99999999-9999-4999-8999-999999999999";
const AUDIENCE = entraClient("22222222-2222-4222-8222-222222222222");
const OTHER_AUDIENCE = "88888888-8888-4888-8888-888888888888";
const CLIENT = entraClient("3333abcd-3333-4333-8333-333333333333");
const SECOND_CLIENT = entraClient("44444444-4444-4444-8444-444444444444");
const UNLISTED_CLIENT = "77777777-7777-4777-8777-777777777777";
const OID = "55555555-5555-4555-8555-555555555555";
const SCOPE = "access_agent";

const SKEW_MS = 60_000;
const NOW_SEC = 1_800_000_000;
const NOW = epochMsOf(NOW_SEC * 1000);

/** A test-built expectation over parsed ids and scope (fixtures.ts); production builds it only through expectationFor. */
const expectation = (clients: NonEmptyArray<string> = [CLIENT, SECOND_CLIENT], tenant: string = TENANT): DelegatedTokenExpectation =>
  delegatedTokenExpectation({ tenant, audience: AUDIENCE, clients, scope: SCOPE });

const EXPECT = expectation();

type Claims = Record<string, unknown>;

/** A claim set every check accepts at NOW. */
const validClaims = (): Claims => ({
  ver: "2.0",
  iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  tid: TENANT,
  aud: AUDIENCE,
  azp: CLIENT,
  oid: OID,
  scp: `User.Read ${SCOPE}`,
  iat: NOW_SEC - 30,
  nbf: NOW_SEC - 30,
  exp: NOW_SEC + 3600,
});

/** `base` with `overrides` applied, an `undefined` override meaning the claim is absent. */
const applyOverrides = (base: Claims, overrides: Claims): Claims =>
  Object.fromEntries(
    Object.entries({ ...base, ...overrides }).filter(([key]) => !(Object.hasOwn(overrides, key) && overrides[key] === undefined)),
  );

const withClaims = (overrides: Claims): Claims => applyOverrides(validClaims(), overrides);

const refusal = (reason: Exclude<DelegatedTokenInvalidReason, "signature">): { ok: false; error: ClaimRefusal } => ({
  ok: false,
  error: { kind: "delegated-token-invalid", reason },
});

const validate = (claims: unknown, nowMs: EpochMs = NOW, expect: DelegatedTokenExpectation = EXPECT) =>
  validateEntraUserTokenClaims(claims, expect, nowMs);

// ── Derivations ──────────────────────────────────────────────────────────────

describe("issuerFor and jwksUriFor", () => {
  test("FR-008: issuerFor is the tenant's Entra v2.0 issuer", () => {
    expect(issuerFor(TENANT)).toBe(`https://login.microsoftonline.com/${TENANT}/v2.0`);
  });

  test("FR-008: jwksUriFor is the tenant's Entra v2.0 signing-key URL", () => {
    expect(jwksUriFor(TENANT)).toBe(`https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`);
  });

  test("FR-008: the validator checks iss against issuerFor(expect.tenant), so the two cannot drift", async () => {
    await fc.assert(
      fc.property(fc.uuid(), (tenant) => {
        const expect = expectation(undefined, tenant);
        const claims = withClaims({ tid: tenant, iss: issuerFor(entraTenant(tenant)) });
        return validateEntraUserTokenClaims(claims, expect, NOW).ok;
      }),
    );
  });
});

// ── Acceptance ───────────────────────────────────────────────────────────────

describe("validateEntraUserTokenClaims accepts", () => {
  test("FR-008: a claim set passing every check yields the principal, the client and the expiry", () => {
    const result = validate(validClaims());
    expect(result).toEqual({
      ok: true,
      value: { principal: { oid: OID, tid: TENANT }, client: CLIENT, expiresAtMs: (NOW_SEC + 3600) * 1000 },
    } as never);
  });

  test("FR-008: any allowlisted client is accepted, and the verified client is the token's azp", () => {
    const result = validate(withClaims({ azp: SECOND_CLIENT }));
    expect(result.ok && result.value.client).toBe(SECOND_CLIENT);
  });

  test("FR-008: the configured scope is accepted wherever it sits among the space-separated scopes", () => {
    for (const scp of [SCOPE, `${SCOPE} User.Read`, `User.Read ${SCOPE} Mail.Read`, `User.Read  ${SCOPE}`]) {
      expect(validate(withClaims({ scp })).ok).toBe(true);
    }
  });

  test("FR-008: the claim set is read, never written", () => {
    const claims = Object.freeze(validClaims());
    expect(validate(claims).ok).toBe(true);
    expect(claims).toEqual(validClaims());
  });
});

// ── Each refusal reason ──────────────────────────────────────────────────────

describe("validateEntraUserTokenClaims refuses", () => {
  test("AS-023: a non-object claim set is malformed", () => {
    for (const claims of [null, undefined, "claims", 42, true, [], [validClaims()]]) {
      expect(validate(claims)).toEqual(refusal("malformed"));
    }
  });

  test("AS-023: a missing or non-GUID oid or tid is malformed", () => {
    for (const overrides of [
      { oid: undefined },
      { oid: "not-a-guid" },
      { oid: 42 },
      { oid: `${OID}x` },
      { oid: ` ${OID}` },
      { tid: undefined },
      { tid: "contoso.onmicrosoft.com" },
      { tid: 7 },
      { tid: `${TENANT}\n` },
    ]) {
      expect(validate(withClaims(overrides))).toEqual(refusal("malformed"));
    }
  });

  test("AS-023: a missing or non-numeric exp or nbf is malformed", () => {
    for (const overrides of [
      { exp: undefined },
      { exp: String(NOW_SEC + 3600) },
      { exp: Number.NaN },
      { exp: Number.POSITIVE_INFINITY },
      { exp: -1 },
      { exp: Number.MAX_VALUE },
      { nbf: undefined },
      { nbf: String(NOW_SEC) },
      { nbf: Number.NaN },
      { nbf: Number.NEGATIVE_INFINITY },
      { nbf: -1 },
      { nbf: null },
    ]) {
      expect(validate(withClaims(overrides))).toEqual(refusal("malformed"));
    }
  });

  test("AS-023: a token version other than 2.0 is refused {version}", () => {
    for (const ver of [undefined, "1.0", "2", 2, "2.0 ", null]) {
      expect(validate(withClaims({ ver }))).toEqual(refusal("version"));
    }
  });

  test("AS-023: an issuer other than the tenant's v2.0 issuer is refused {issuer}", () => {
    for (const iss of [
      undefined,
      `https://sts.windows.net/${TENANT}/`,
      `https://login.microsoftonline.com/${FOREIGN_TENANT}/v2.0`,
      `https://login.microsoftonline.com/${TENANT}/v2.0/`,
      `https://login.microsoftonline.com/${TENANT.toUpperCase()}/v2.0`,
      [`https://login.microsoftonline.com/${TENANT}/v2.0`],
    ]) {
      expect(validate(withClaims({ iss }))).toEqual(refusal("issuer"));
    }
  });

  test("AS-023: a foreign tenant is refused {tenant}", () => {
    expect(validate(withClaims({ tid: FOREIGN_TENANT }))).toEqual(refusal("tenant"));
  });

  test("AS-023: an audience other than the expected one is refused {audience}", () => {
    for (const aud of [undefined, OTHER_AUDIENCE, `api://${AUDIENCE}`, [AUDIENCE], [AUDIENCE, OTHER_AUDIENCE], ""]) {
      expect(validate(withClaims({ aud }))).toEqual(refusal("audience"));
    }
  });

  test("AS-040: a token whose azp is absent or outside the allowlist is refused {client}", () => {
    for (const azp of [undefined, UNLISTED_CLIENT, CLIENT.toUpperCase(), `${CLIENT} `, [CLIENT], 42, ""]) {
      expect(validate(withClaims({ azp }))).toEqual(refusal("client"));
    }
  });

  test("AS-040: an allowlist without the token's client refuses it {client}, whatever else it lists", () => {
    expect(validate(validClaims(), NOW, expectation([SECOND_CLIENT]))).toEqual(refusal("client"));
  });

  test("AS-023: a token expired by more than the 60 s skew is refused {expired}", () => {
    expect(validate(withClaims({ exp: NOW_SEC - 3600, nbf: NOW_SEC - 7200 }))).toEqual(refusal("expired"));
  });

  test("FR-008: expiry tolerates exactly 60 s of skew: valid until exp + 60 s, refused from it", () => {
    const exp = NOW_SEC - 60;
    const claims = withClaims({ exp, nbf: exp - 600 });
    expect(validate(claims, epochMsOf(exp * 1000 + SKEW_MS - 1)).ok).toBe(true);
    expect(validate(claims, epochMsOf(exp * 1000 + SKEW_MS))).toEqual(refusal("expired"));
  });

  test("FR-008: a token not yet valid by more than the 60 s skew is refused {not-yet-valid}", () => {
    expect(validate(withClaims({ nbf: NOW_SEC + 3600 }))).toEqual(refusal("not-yet-valid"));
  });

  test("FR-008: not-before tolerates exactly 60 s of skew: valid from nbf − 60 s, refused before it", () => {
    const nbf = NOW_SEC + 60;
    const claims = withClaims({ nbf });
    expect(validate(claims, epochMsOf(nbf * 1000 - SKEW_MS)).ok).toBe(true);
    expect(validate(claims, epochMsOf(nbf * 1000 - SKEW_MS - 1))).toEqual(refusal("not-yet-valid"));
  });

  test("AS-023: an app-only token (no scp, or a non-string scp) is refused {not-delegated}", () => {
    for (const overrides of [{ scp: undefined, roles: ["Mail.Send"] }, { scp: undefined }, { scp: [SCOPE] }, { scp: 1 }]) {
      expect(validate(withClaims(overrides))).toEqual(refusal("not-delegated"));
    }
  });

  test("AS-040: a scp lacking the configured scope as a whole token is refused {scope}, never matched as a substring", () => {
    for (const scp of [
      "",
      "User.Read",
      "User.Read Calendars.ReadWrite.Unlisted",
      `${SCOPE}_admin`,
      `x${SCOPE}`,
      `${SCOPE}.read`,
      `User.Read,${SCOPE}`,
      `User.Read\t${SCOPE}`,
      SCOPE.toUpperCase(),
    ]) {
      expect(validate(withClaims({ scp }))).toEqual(refusal("scope"));
    }
  });
});

// ── No claim value in a refusal ──────────────────────────────────────────────

describe("refusals name the check only", () => {
  test("AS-040: a refusal is exactly {kind, reason}, never carrying a claim value", () => {
    const secretish = "Calendars.ReadWrite.Unlisted";
    for (const claims of [
      withClaims({ azp: UNLISTED_CLIENT }),
      withClaims({ scp: `User.Read ${secretish}` }),
      withClaims({ tid: FOREIGN_TENANT }),
      withClaims({ oid: "attacker-chosen-oid" }),
    ]) {
      const result = validate(claims);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(Object.keys(result.error).sort()).toEqual(["kind", "reason"]);
      const rendered = JSON.stringify(result);
      for (const value of [UNLISTED_CLIENT, secretish, FOREIGN_TENANT, "attacker-chosen-oid"]) {
        expect(rendered).not.toContain(value);
      }
    }
  });
});

// ── Property: accepts iff all constraints hold; the first failure wins ───────

/** AD-7's fixed refusal order. */
const ORDER = [
  "malformed",
  "version",
  "issuer",
  "tenant",
  "audience",
  "client",
  "expired",
  "not-yet-valid",
  "not-delegated",
  "scope",
] as const satisfies readonly Exclude<DelegatedTokenInvalidReason, "signature">[];

type Check = (typeof ORDER)[number];

/**
 * One way to break each check, applied to a claim set that otherwise passes:
 * each breaker violates its own check and no check ordered before it, so the
 * expected reason is the first broken check in ORDER.
 */
const breakers: { readonly [C in Check]: fc.Arbitrary<(claims: Claims) => unknown> } = {
  malformed: fc.oneof(
    fc.constantFrom<unknown>(null, "claims", 42, []).map((replacement) => () => replacement),
    fc
      .constantFrom<Claims>(
        { oid: undefined },
        { oid: "not-a-guid" },
        { tid: undefined },
        { tid: 12 },
        { exp: undefined },
        { exp: "soon" },
        { nbf: undefined },
        { nbf: -5 },
      )
      .map((overrides) => (claims: Claims) => applyOverrides(claims, overrides)),
  ),
  version: fc.constantFrom<unknown>("1.0", undefined, 2).map((ver) => (claims: Claims) => ({ ...claims, ver })),
  issuer: fc
    .constantFrom(`https://sts.windows.net/${TENANT}/`, issuerFor(entraTenant(FOREIGN_TENANT)), "")
    .map((iss) => (claims: Claims) => ({ ...claims, iss })),
  tenant: fc
    .uuid()
    .filter((tid) => tid !== TENANT)
    .map((tid) => (claims: Claims) => ({ ...claims, tid })),
  audience: fc
    .uuid()
    .filter((aud) => aud !== AUDIENCE)
    .map((aud) => (claims: Claims) => ({ ...claims, aud })),
  client: fc.oneof(
    fc
      .uuid()
      .filter((azp) => azp !== CLIENT && azp !== SECOND_CLIENT)
      .map((azp) => (claims: Claims) => ({ ...claims, azp })),
    fc.constant((claims: Claims) => applyOverrides(claims, { azp: undefined })),
  ),
  expired: fc
    .integer({ min: SKEW_MS, max: 10 * 365 * 86_400_000 })
    .map((pastBy) => (claims: Claims) => ({ ...claims, exp: (NOW - pastBy) / 1000 })),
  "not-yet-valid": fc
    .integer({ min: SKEW_MS + 1, max: 10 * 365 * 86_400_000 })
    .map((aheadBy) => (claims: Claims) => ({ ...claims, nbf: (NOW + aheadBy) / 1000 })),
  "not-delegated": fc.constant((claims: Claims) => applyOverrides(claims, { scp: undefined, roles: ["Mail.Send"] })),
  scope: fc
    .array(fc.stringMatching(/^[A-Za-z._]{1,12}$/), { maxLength: 4 })
    .filter((scopes) => !scopes.includes(SCOPE))
    .map((scopes) => (claims: Claims) => ({ ...claims, scp: scopes.join(" ") })),
};

/** A valid claim set with generated identities, lifetimes and extra scopes. */
const validClaimsArb = fc
  .record({
    oid: fc.uuid(),
    azp: fc.constantFrom<string>(CLIENT, SECOND_CLIENT),
    nbfAgoMs: fc.integer({ min: -SKEW_MS, max: 86_400_000 }),
    expInMs: fc.integer({ min: 1 - SKEW_MS, max: 86_400_000 }),
    scopes: fc.array(fc.stringMatching(/^[A-Za-z._]{1,12}$/), { maxLength: 3 }),
    at: fc.nat({ max: 3 }),
  })
  .map(({ oid, azp, nbfAgoMs, expInMs, scopes, at }) => ({
    ...validClaims(),
    oid,
    azp,
    nbf: (NOW - nbfAgoMs) / 1000,
    exp: (NOW + expInMs) / 1000,
    scp: [...scopes.slice(0, at), SCOPE, ...scopes.slice(at)].join(" "),
  }));

/**
 * A subset of the checks to break, each with its breaker. Breakers apply in
 * reverse AD-7 order, so a later check's breaker never repairs an earlier
 * check's field (the scope breaker cannot restore a scp the not-delegated one
 * removed, the expiry breakers cannot restore an exp the malformed one removed).
 */
const brokenChecksArb = fc
  .subarray([...ORDER])
  .chain((checks) => fc.tuple(fc.constant(checks), fc.tuple(...checks.map((check) => breakers[check]))));

describe("validateEntraUserTokenClaims property", () => {
  test("AS-023: accepts iff every constraint holds; otherwise the reason is the first failing check in AD-7's order", async () => {
    await fc.assert(
      fc.property(validClaimsArb, brokenChecksArb, (claims, [checks, breaks]) => {
        let broken: unknown = claims;
        for (const apply of [...breaks].reverse()) {
          if (typeof broken === "object" && broken !== null && !Array.isArray(broken)) {
            broken = apply(broken as Claims);
          }
        }
        const result = validate(broken);
        const first = ORDER.find((check) => checks.includes(check));
        if (first === undefined) {
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.value.principal).toEqual({ oid: claims.oid, tid: TENANT } as never);
          expect<string>(result.value.client).toBe(claims.azp);
          expect<number>(result.value.expiresAtMs).toBe(claims.exp * 1000);
        } else {
          expect(result).toEqual(refusal(first));
        }
      }),
      { numRuns: 500 },
    );
  });
});
