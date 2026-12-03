/**
 * Tests for the pure realm JWT claim validator (host domain).
 *
 * @satisfies FR-306 — iss/aud enforcement for fugue-platform OIDC tokens.
 * @satisfies FR-307 — sub/azp extraction on success.
 *
 * The validator is PURE and assumes the signature was already verified by the
 * injected verifier in the imperative shell — these tests exercise the claim
 * policy only (no crypto, no network).
 */

import { describe, it, expect } from "bun:test";
import {
  validateRealmJwtClaims,
  describeAuthError,
  unauthorizedMessageOf,
  parseRealmSubject,
  realmUserIdentityOf,
} from "../jwt-validation.js";
import type { AuthenticatedUser, RealmJwtDeps, SignatureVerifiedClaims } from "../jwt-validation.js";
import { markTeam, type Team } from "../auth.js";

const EXPECTED_ISS = "https://kc.example.com/realms/fugue-platform";
const EXPECTED_AUD = "fugue-host";
const NOW = 1_700_000_000; // UNIX seconds
// The realm's Entra principal claims, spelled in upper case to prove the
// validator yields the canonical lowercase GUID Entra puts in its own tokens.
const ENTRA_OID = "6F1C1D2E-3B4A-4C5D-8E6F-7A8B9C0D1E2F";
const ENTRA_TID = "0A1B2C3D-4E5F-4061-8273-94A5B6C7D8E9";

// Loosely typed (Record, not RealmJwtClaims): these tests deliberately feed
// malformed `teams` values to exercise the value-level parse, and `validate`
// consumes `unknown` anyway. The `teams` brand (`Team[]`) is enforced on the
// validator's OUTPUT, asserted below.
const baseClaims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: EXPECTED_ISS,
  aud: EXPECTED_AUD,
  exp: NOW + 300,
  sub: "user-123",
  azp: "fugue-frontend",
  teams: ["team-a", "team-b"],
  entra_oid: ENTRA_OID,
  entra_tid: ENTRA_TID,
  ...over,
});

/** `claims` with `keys` absent: the claim set a test feeds with those claims missing. */
const without = (claims: Readonly<Record<string, unknown>>, ...keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(claims).filter(([key]) => !keys.includes(key)));

// These tests probe the DEFENSIVE value-level parse, so they deliberately feed
// malformed inputs. The `validateRealmJwtClaims` signature now requires
// `SignatureVerifiedClaims` (C5) — the brand attests SIGNATURE verification, not
// value sanity — so the test casts past the brand to exercise the runtime checks
// that still guard the claim VALUES.
const validate = (claims: unknown) =>
  validateRealmJwtClaims(claims as unknown as SignatureVerifiedClaims, {
    expectedIss: EXPECTED_ISS,
    expectedAud: EXPECTED_AUD,
    now: NOW,
  });

describe("validateRealmJwtClaims", () => {
  describe("valid", () => {
    it("returns ok({sub, azp, teams}) for valid claims (aud as string)", () => {
      const res = validate(baseClaims());
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.sub as string).toBe("user-123");
        expect(res.value.azp).toBe("fugue-frontend");
        expect(res.value.teams).toEqual([markTeam("team-a"), markTeam("team-b")]);
      }
    });

    it("accepts aud as an array containing the expected audience", () => {
      const res = validate(baseClaims({ aud: ["account", EXPECTED_AUD, "other"] }));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.sub as string).toBe("user-123");
    });
  });

  describe("malformed", () => {
    it("rejects a non-object", () => {
      const res = validate("not-an-object");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects null", () => {
      const res = validate(null);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects missing sub", () => {
      const rest = without(baseClaims(), "sub");
      const res = validate(rest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects missing azp", () => {
      const rest = without(baseClaims(), "azp");
      const res = validate(rest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects non-numeric exp", () => {
      const res = validate({ ...baseClaims(), exp: "soon" as unknown as number });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects an empty aud array", () => {
      const res = validate(baseClaims({ aud: [] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects an aud array with a non-string element", () => {
      const res = validate(baseClaims({ aud: [EXPECTED_AUD, 42 as unknown as string] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });
  });

  // ── teams claim (FR-020) — defensive parse, mirrors the aud-array branch ──
  // Fail-closed treatment: ABSENT → empty list (a user in no team runs no
  // team's DAGs); PRESENT-but-malformed (non-array / non-string|empty element)
  // → `malformed` (a wrong-typed claim is never silently coerced to "no teams").
  describe("teams claim parse", () => {
    it("carries a valid teams array through to the AuthenticatedUser", () => {
      const res = validate(baseClaims({ teams: ["alpha", "beta"] }));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.teams).toEqual([markTeam("alpha"), markTeam("beta")]);
    });

    it("canonicalizes mixed-case / whitespace team claims (issuer 'Team-A' must authorize a registered 'team-a')", () => {
      // The ingestion boundary lowercases + trims so a verified claim `===`-matches
      // the registered, always-canonical team in canAccessDag — otherwise a member
      // of `team-a` whose issuer emits `Team-A` is wrongly 403'd (fail-closed bug).
      const res = validate(baseClaims({ teams: ["Team-A", "  BETA  "] }));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.teams).toEqual([markTeam("team-a"), markTeam("beta")]);
    });

    it("accepts an empty teams array (well-formed; means 'no teams')", () => {
      const res = validate(baseClaims({ teams: [] }));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.teams).toEqual([]);
    });

    it("treats an ABSENT teams claim as the empty list (fail-closed, not malformed)", () => {
      const rest = without(baseClaims(), "teams");
      const res = validate(rest);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.teams).toEqual([]);
    });

    it("rejects a non-array teams claim as malformed", () => {
      const res = validate(baseClaims({ teams: "team-a" as unknown as string[] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects a teams array with a non-string element as malformed", () => {
      const res = validate(baseClaims({ teams: ["team-a", 7 as unknown as string] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects a teams array with an empty-string element as malformed", () => {
      const res = validate(baseClaims({ teams: ["team-a", ""] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects a null teams claim as malformed (present-but-wrong-typed, not coerced)", () => {
      const res = validate(baseClaims({ teams: null as unknown as string[] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });
  });

  // ── Entra principal (FR-009, FR-020): entra_oid / entra_tid are REQUIRED ──
  // A realm user token without a well-formed Entra principal is refused at the
  // boundary with a typed error naming the claims; no AuthenticatedUser with an
  // absent principal can exist.
  describe("entra principal (entra_oid, entra_tid)", () => {
    it("carries the parsed principal, canonical lowercase, on the AuthenticatedUser", () => {
      const res = validate(baseClaims());
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect<object>(res.value.entra).toEqual({ oid: ENTRA_OID.toLowerCase(), tid: ENTRA_TID.toLowerCase() });
        expect(res.value.entra.oid as string).toBe("6f1c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f");
      }
    });

    it("refuses a token without entra_oid, naming that claim", () => {
      const rest = without(baseClaims(), "entra_oid");
      expect(validate(rest)).toEqual({ ok: false, error: { kind: "entra-principal-invalid", claims: ["entra_oid"] } });
    });

    it("refuses a token without entra_tid, naming that claim", () => {
      const rest = without(baseClaims(), "entra_tid");
      expect(validate(rest)).toEqual({ ok: false, error: { kind: "entra-principal-invalid", claims: ["entra_tid"] } });
    });

    it("refuses a token without either claim, naming both", () => {
      const rest = without(baseClaims(), "entra_oid", "entra_tid");
      expect(validate(rest)).toEqual({ ok: false, error: { kind: "entra-principal-invalid", claims: ["entra_oid", "entra_tid"] } });
    });

    it.each([
      ["a non-GUID string", "not-a-guid"],
      ["an empty string", ""],
      ["a number", 42],
      ["a GUID with braces", `{${ENTRA_OID}}`],
      ["null", null],
    ])("refuses an entra_oid that is %s", (_label, value) => {
      expect(validate(baseClaims({ entra_oid: value }))).toEqual({
        ok: false,
        error: { kind: "entra-principal-invalid", claims: ["entra_oid"] },
      });
    });

    it("refuses a malformed entra_tid even when entra_oid is well-formed", () => {
      expect(validate(baseClaims({ entra_tid: "tenant-a" }))).toEqual({
        ok: false,
        error: { kind: "entra-principal-invalid", claims: ["entra_tid"] },
      });
    });

    it("judges iss/aud/exp before the principal: a foreign-issuer token without one is wrong-issuer", () => {
      const rest = without(baseClaims({ iss: "https://evil.example.com/realms/x" }), "entra_oid", "entra_tid");
      const res = validate(rest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("wrong-issuer");
    });

    it("judges expiry before the principal: an expired token without one is expired", () => {
      const rest = without(baseClaims({ exp: NOW }), "entra_oid");
      const res = validate(rest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("expired");
    });

    it("never carries a claim value into the refusal", () => {
      const res = validate(baseClaims({ entra_oid: "leaky-value-123" }));
      expect(JSON.stringify(res)).not.toContain("leaky-value-123");
    });
  });

  describe("parseRealmSubject", () => {
    it("brands a non-empty string as the realm subject", () => {
      expect<unknown>(parseRealmSubject("user-123")).toEqual({ ok: true, value: "user-123" });
    });

    it.each([[""], [42], [undefined], [null]])("refuses %p", (raw) => {
      expect(parseRealmSubject(raw)).toEqual({ ok: false, error: "realm-subject-invalid" });
    });

    it("is the subject validateRealmJwtClaims yields", () => {
      const res = validate(baseClaims({ sub: "user-xyz" }));
      expect<unknown>(res.ok && res.value.sub).toBe("user-xyz");
    });
  });

  describe("wrong-issuer", () => {
    it("rejects a token from a different issuer", () => {
      const res = validate(baseClaims({ iss: "https://evil.example.com/realms/fugue-platform" }));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.kind).toBe("wrong-issuer");
        if (res.error.kind === "wrong-issuer") expect(res.error.expected).toBe(EXPECTED_ISS);
      }
    });
  });

  describe("wrong-audience", () => {
    it("rejects a token whose aud (string) is not fugue-host", () => {
      const res = validate(baseClaims({ aud: "some-other-service" }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("wrong-audience");
    });

    it("rejects a token whose aud array lacks fugue-host", () => {
      const res = validate(baseClaims({ aud: ["account", "other"] }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("wrong-audience");
    });
  });

  describe("expired (boundary)", () => {
    it("rejects when exp < now", () => {
      const res = validate(baseClaims({ exp: NOW - 1 }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("expired");
    });

    it("rejects when exp === now (expiring exactly now is expired, fail-closed)", () => {
      const res = validate(baseClaims({ exp: NOW }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("expired");
    });

    it("accepts when exp === now + 1 (strictly future)", () => {
      const res = validate(baseClaims({ exp: NOW + 1 }));
      expect(res.ok).toBe(true);
    });
  });

  describe("non-finite now (fail-closed clock guard)", () => {
    // A NaN/Infinity `now` would make `exp <= now` evaluate to `false` even for
    // a long-expired token (`exp <= NaN` is always false), silently reviving it.
    // The guard rejects the bad clock as `malformed` BEFORE the expiry check, so
    // an expired token can never read as valid no matter the injected clock.
    const validateAt = (claims: unknown, now: number) =>
      validateRealmJwtClaims(claims as unknown as SignatureVerifiedClaims, { expectedIss: EXPECTED_ISS, expectedAud: EXPECTED_AUD, now });

    it("rejects a NaN now on an otherwise-valid-but-expired claim set (not ok)", () => {
      const expired = baseClaims({ exp: NOW - 1 });
      const res = validateAt(expired, Number.NaN);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects an Infinity now on an otherwise-valid-but-expired claim set (not ok)", () => {
      const expired = baseClaims({ exp: NOW - 1 });
      const res = validateAt(expired, Number.POSITIVE_INFINITY);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects a -Infinity now as malformed too", () => {
      const res = validateAt(baseClaims(), Number.NEGATIVE_INFINITY);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });
  });

  describe("nbf (not-before) — optional, fail-closed when present (review suggestion)", () => {
    it("rejects a token whose nbf is strictly after now as not-yet-valid", () => {
      const res = validate(baseClaims({ nbf: NOW + 60 } as never));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("not-yet-valid");
    });

    it("accepts a token whose nbf is at or before now", () => {
      expect(validate(baseClaims({ nbf: NOW } as never)).ok).toBe(true);
      expect(validate(baseClaims({ nbf: NOW - 60 } as never)).ok).toBe(true);
    });

    it("ignores an ABSENT nbf (nbf is optional)", () => {
      expect(validate(baseClaims()).ok).toBe(true);
    });

    it("rejects a PRESENT but non-numeric nbf as malformed (fail closed, matching exp's strict parse — A7)", () => {
      const res = validate(baseClaims({ nbf: "soon" } as never));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });

    it("rejects a PRESENT but non-finite nbf (NaN) as malformed", () => {
      const res = validate(baseClaims({ nbf: Number.NaN } as never));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed");
    });
  });

  describe("describeAuthError", () => {
    it("never leaks token internals and covers every kind", () => {
      expect(describeAuthError({ kind: "malformed", reason: "x" })).toContain("malformed");
      expect(describeAuthError({ kind: "wrong-issuer", expected: "a", actual: "b" })).toContain("issuer");
      expect(describeAuthError({ kind: "wrong-audience", expected: "a", actual: "b" })).toContain("audience");
      expect(describeAuthError({ kind: "expired", exp: 1, now: 2 })).toContain("expired");
      expect(describeAuthError({ kind: "not-yet-valid", nbf: 2, now: 1 })).toContain("not yet valid");
      expect(describeAuthError({ kind: "entra-principal-invalid", claims: ["entra_oid", "entra_tid"] })).toBe(
        "token lacks a valid Entra principal: entra_oid, entra_tid",
      );
    });
  });

  describe("unauthorizedMessageOf (the 401 text a client sees)", () => {
    it("names the missing Entra principal claims", () => {
      expect(unauthorizedMessageOf({ kind: "entra-principal-invalid", claims: ["entra_tid"] })).toBe(
        "Realm token lacks a valid Entra principal: entra_tid",
      );
    });

    it("stays generic for every other refusal (no claim value reaches the client)", () => {
      expect(unauthorizedMessageOf({ kind: "malformed", reason: "missing or non-string 'sub'" })).toBe("Invalid bearer token");
      expect(unauthorizedMessageOf({ kind: "wrong-issuer", expected: "a", actual: "https://evil" })).toBe("Invalid bearer token");
      expect(unauthorizedMessageOf({ kind: "wrong-audience", expected: "a", actual: "b" })).toBe("Invalid bearer token");
      expect(unauthorizedMessageOf({ kind: "expired", exp: 1, now: 2 })).toBe("Invalid bearer token");
      expect(unauthorizedMessageOf({ kind: "not-yet-valid", nbf: 2, now: 1 })).toBe("Invalid bearer token");
    });
  });
});

describe("realmUserIdentityOf (the one verified-JWT → user identity mapping)", () => {
  /** An authorizeUserRun spy: every (user, team) it was asked about, answering `answer(team)`. */
  const spyPolicy = (answer: (team: Team) => boolean) => {
    const calls: (readonly [AuthenticatedUser, Team])[] = [];
    const deps: RealmJwtDeps = {
      verify: () => Promise.reject(new Error("realmUserIdentityOf never verifies: its claims arrive verified")),
      expectedIss: EXPECTED_ISS,
      expectedAud: EXPECTED_AUD,
      authorizeUserRun: (user, team) => {
        calls.push([user, team]);
        return answer(team);
      },
    };
    return { calls, deps };
  };
  const identityOf = (claims: Record<string, unknown>, deps: RealmJwtDeps, now = NOW) =>
    realmUserIdentityOf(claims as unknown as SignatureVerifiedClaims, deps, now);

  it("builds the user identity from the validated user: sub, azp and the canonical Entra principal, nothing else", () => {
    const { calls, deps } = spyPolicy(() => true);
    const identity = identityOf(baseClaims(), deps);
    if (!identity.ok || identity.value.kind !== "user") throw new Error("expected a user identity");
    const { canRunDag, ...attribution } = identity.value;
    expect(attribution).toEqual({
      kind: "user",
      sub: parseRealmSubjectOrThrow("user-123"),
      azp: "fugue-frontend",
      entra: { oid: ENTRA_OID.toLowerCase(), tid: ENTRA_TID.toLowerCase() },
    } as typeof attribution);
    expect(typeof canRunDag).toBe("function");
    expect(calls).toEqual([]);
  });

  it("canRunDag asks the wiring site's policy once per call, with the very user this token authenticated, and answers its boolean", () => {
    const allowed = markTeam("team-a");
    const { calls, deps } = spyPolicy((team) => team === allowed);
    const identity = identityOf(baseClaims(), deps);
    if (!identity.ok || identity.value.kind !== "user") throw new Error("expected a user identity");
    const authenticated = validate(baseClaims());
    if (!authenticated.ok) throw new Error("expected the claims to validate");

    expect(identity.value.canRunDag(allowed)).toBe(true);
    expect(identity.value.canRunDag(markTeam("team-z"))).toBe(false);
    expect(calls).toEqual([
      [authenticated.value, allowed],
      [authenticated.value, markTeam("team-z")],
    ]);
    // The user handed to the policy carries the token's own teams and Entra principal.
    const [[user]] = calls as [readonly [AuthenticatedUser, Team]];
    expect(user.teams).toEqual([markTeam("team-a"), markTeam("team-b")]);
    expect(user.entra).toEqual(authenticated.value.entra);
  });

  it("a refused token answers its AuthError and builds no identity: the policy is never consulted", () => {
    const { calls, deps } = spyPolicy(() => true);
    expect(identityOf(without(baseClaims(), "entra_oid"), deps)).toEqual({
      ok: false,
      error: { kind: "entra-principal-invalid", claims: ["entra_oid"] },
    });
    expect(identityOf(baseClaims({ iss: "https://evil.example.com" }), deps)).toEqual({
      ok: false,
      error: { kind: "wrong-issuer", expected: EXPECTED_ISS, actual: "https://evil.example.com" },
    });
    expect(calls).toEqual([]);
  });

  it("judges expiry at the instant it is given (nowSeconds), not at any ambient clock", () => {
    const { deps } = spyPolicy(() => true);
    expect(identityOf(baseClaims(), deps, NOW).ok).toBe(true);
    expect(identityOf(baseClaims(), deps, NOW + 300)).toEqual({ ok: false, error: { kind: "expired", exp: NOW + 300, now: NOW + 300 } });
  });
});

/** The realm subject the validator mints for `raw`, through its one parser. */
const parseRealmSubjectOrThrow = (raw: string) => {
  const parsed = parseRealmSubject(raw);
  if (!parsed.ok) throw new Error(`fixture: ${raw} is no realm subject`);
  return parsed.value;
};
