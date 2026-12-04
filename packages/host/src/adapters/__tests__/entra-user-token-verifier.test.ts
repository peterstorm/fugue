/**
 * Tests for adapters/entra-user-token-verifier.ts: the Entra user token's
 * signature check (AD-7, FR-008, AS-023) and the tenant signing-key resolver it
 * reads through.
 *
 * - a token signed by the tenant's published key is signature-verified, carrying
 *   its claims only (never the token); claim policy (expiry included) is the
 *   pure validator's, so an expired but well-signed token still verifies here
 * - a forged, tampered or unknown-kid token is signature-rejected{signature},
 *   and so is a kid-less token against several published keys; a kid-less
 *   token against a single published key is checked against that key
 * - alg allowlist: RS256 only; HS256, RS384, PS256, ES256 and none are refused
 *   {signature} before any key fetch
 * - an unparseable JWS is signature-rejected{malformed}, with no key fetch
 * - the keys are fetched from jwksUriFor(step.expect.tenant) through the injected
 *   JWKS transport, once per tenant (lazyJwks, single flight), and key rotation
 *   is picked up through that same transport; unknown-kid tokens inside jose's
 *   refetch cooldown do not each refetch
 * - a JWKS outage or an abort is never a token verdict: the call rejects
 *
 * The JWKS transport is an in-process fake publishing jose-generated keys: a
 * real signature round trip, no network.
 */

import { afterEach, describe, expect, test, setSystemTime } from "bun:test";
import { match } from "ts-pattern";
import { CompactSign, SignJWT, exportJWK, generateKeyPair, generateSecret, type CryptoKey, type JWK } from "jose";
import { createEntraJwks, verifyEntraUserToken } from "../entra-user-token-verifier.js";
import { jwksUriFor } from "../../domain/entra-user-token.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type {
  DelegatedTokenExpectation,
  EntraTenantId,
  JwksTransport,
  VerifyDelegatedStep,
} from "../../domain/run-authority-contract.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const TENANT = "1111abcd-1111-4111-8111-111111111111" as EntraTenantId;
const OTHER_TENANT = "9999abcd-9999-4999-8999-999999999999" as EntraTenantId;

const CLAIMS = {
  ver: "2.0",
  iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  tid: TENANT,
  oid: "55555555-5555-4555-8555-555555555555",
  scp: "access_agent",
} as const;

/** A verify-delegated step for `token`; only `token` and `expect.tenant` reach the verifier. */
const stepFor = (token: string, tenant: EntraTenantId = TENANT): VerifyDelegatedStep => ({
  kind: "verify-delegated",
  token: redactSecret(token),
  expect: { tenant } as DelegatedTokenExpectation,
  pending: {} as VerifyDelegatedStep["pending"],
});

type Signer = { readonly kid: string; readonly jwk: JWK; readonly privateKey: CryptoKey; readonly alg: string };

const keySigner = async (kid: string, alg = "RS256"): Promise<Signer> => {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  return { kid, alg, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, use: "sig" } };
};

const sign = (signer: Signer, claims: Record<string, unknown> = CLAIMS, header: Record<string, unknown> = {}) =>
  new SignJWT({ ...claims })
    .setProtectedHeader({ alg: signer.alg, typ: "JWT", kid: signer.kid, ...header })
    .sign(signer.privateKey);

const b64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

// ── In-process JWKS transport ────────────────────────────────────────────────

type JwksAnswer =
  | { readonly kind: "publish"; readonly keys: readonly JWK[] }
  | { readonly kind: "status"; readonly status: number }
  | { readonly kind: "document"; readonly json: unknown }
  | { readonly kind: "network-failure" }
  | { readonly kind: "hang" };

type FakeJwks = {
  readonly transport: JwksTransport;
  readonly calls: string[];
  answer: (answer: JwksAnswer) => void;
};

const fakeJwks = (initial: JwksAnswer): FakeJwks => {
  let current = initial;
  const calls: string[] = [];
  const transport: JwksTransport = async (url) => {
    calls.push(url);
    return match(current)
      .with({ kind: "publish" }, ({ keys }) => Promise.resolve({ status: 200, json: { keys } }))
      .with({ kind: "status" }, ({ status }) => Promise.resolve({ status, json: {} }))
      .with({ kind: "document" }, ({ json }) => Promise.resolve({ status: 200, json }))
      .with({ kind: "network-failure" }, () => Promise.reject(new TypeError("fetch failed")))
      .with({ kind: "hang" }, () => new Promise<never>(() => {}))
      .exhaustive();
  };
  return {
    transport,
    calls,
    answer: (answer) => {
      current = answer;
    },
  };
};

const never = (): AbortSignal => new AbortController().signal;

afterEach(() => {
  setSystemTime();
});

// ── Signature ────────────────────────────────────────────────────────────────

describe("verifyEntraUserToken: signature", () => {
  test("FR-008: a token signed by the tenant's published key is signature-verified, carrying its claims only", async () => {
    const entra = await keySigner("entra-1");
    const jwks = fakeJwks({ kind: "publish", keys: [entra.jwk] });
    const token = await sign(entra);

    const presentation = await verifyEntraUserToken(stepFor(token), createEntraJwks(jwks.transport), never());

    expect(presentation).toEqual({ kind: "signature-verified", claims: { ...CLAIMS } });
    expect(Object.keys(presentation).sort()).toEqual(["claims", "kind"]);
    expect(JSON.stringify(presentation)).not.toContain(token);
  });

  test("FR-008: claim policy is not the verifier's: an expired, not-yet-valid, foreign-audience token still verifies", async () => {
    const entra = await keySigner("entra-1");
    const jwks = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);
    const claims = { ...CLAIMS, exp: 1, nbf: 4_000_000_000, aud: "someone-else" };

    const presentation = await verifyEntraUserToken(stepFor(await sign(entra, claims)), jwks, never());

    expect(presentation).toEqual({ kind: "signature-verified", claims });
  });

  test("AS-023: a token signed by a rogue key under the tenant's kid is signature-rejected{signature}", async () => {
    const entra = await keySigner("entra-1");
    const rogue = await keySigner("entra-1");
    const jwks = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);

    const presentation = await verifyEntraUserToken(stepFor(await sign(rogue)), jwks, never());

    expect(presentation).toEqual({ kind: "signature-rejected", reason: "signature" });
  });

  test("AS-023: a token whose kid the tenant does not publish is signature-rejected{signature}", async () => {
    const entra = await keySigner("entra-1");
    const unknown = await keySigner("unpublished");
    const jwks = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);

    expect(await verifyEntraUserToken(stepFor(await sign(unknown)), jwks, never())).toEqual({
      kind: "signature-rejected",
      reason: "signature",
    });
  });

  test("AS-023: a tampered payload or signature is signature-rejected{signature}", async () => {
    const entra = await keySigner("entra-1");
    const jwks = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);
    const [header, , signature] = (await sign(entra)).split(".");
    const forgedPayload = `${header}.${b64url(JSON.stringify({ ...CLAIMS, oid: "attacker" }))}.${signature}`;
    const original = await sign(entra);
    const flipped = original.slice(0, -2) + (original.endsWith("AA") ? "BB" : "AA");

    for (const token of [forgedPayload, flipped]) {
      expect(await verifyEntraUserToken(stepFor(token), jwks, never())).toEqual({
        kind: "signature-rejected",
        reason: "signature",
      });
    }
  });

  test("AS-023: a kid-less RS256 token against a tenant publishing several RS256 keys is signature-rejected{signature}, never an outage", async () => {
    const first = await keySigner("entra-a");
    const second = await keySigner("entra-b");
    const jwks = createEntraJwks(fakeJwks({ kind: "publish", keys: [first.jwk, second.jwk] }).transport);

    // Signed by a published key: only the missing kid leaves the key ambiguous.
    const kidless = await sign(second, CLAIMS, { kid: undefined });
    expect(JSON.parse(Buffer.from(kidless.split(".")[0] ?? "", "base64url").toString("utf8"))).not.toHaveProperty("kid");

    expect(await verifyEntraUserToken(stepFor(kidless), jwks, never())).toEqual({
      kind: "signature-rejected",
      reason: "signature",
    });
  });

  test("AS-023: a kid-less RS256 token against a single-key set is matched to that key (jose's contract, pinned)", async () => {
    const entra = await keySigner("entra-1");
    const rogue = await keySigner("entra-1");
    const jwks = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);

    expect(await verifyEntraUserToken(stepFor(await sign(entra, CLAIMS, { kid: undefined })), jwks, never())).toEqual({
      kind: "signature-verified",
      claims: { ...CLAIMS },
    });
    // The lone key is still checked: a kid-less token under any other key is refused.
    expect(await verifyEntraUserToken(stepFor(await sign(rogue, CLAIMS, { kid: undefined })), jwks, never())).toEqual({
      kind: "signature-rejected",
      reason: "signature",
    });
  });
});

// ── Alg allowlist ────────────────────────────────────────────────────────────

describe("verifyEntraUserToken: RS256 only", () => {
  test("AS-023: every algorithm but RS256 is refused {signature}, even over a published key, before any key fetch", async () => {
    const rs384 = await keySigner("rs384", "RS384");
    const ps256 = await keySigner("ps256", "PS256");
    const es256 = await keySigner("es256", "ES256");
    const hmac = await generateSecret("HS256", { extractable: true });
    const hs256 = await new SignJWT({ ...CLAIMS }).setProtectedHeader({ alg: "HS256", kid: "hs" }).sign(hmac);
    const none = `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify(CLAIMS))}.`;
    const jwks = fakeJwks({
      kind: "publish",
      keys: [rs384.jwk, ps256.jwk, es256.jwk, { ...(await exportJWK(hmac)), kid: "hs" }],
    });
    const resolver = createEntraJwks(jwks.transport);

    for (const token of [await sign(rs384), await sign(ps256), await sign(es256), hs256, none]) {
      expect(await verifyEntraUserToken(stepFor(token), resolver, never())).toEqual({
        kind: "signature-rejected",
        reason: "signature",
      });
    }
    expect(jwks.calls).toHaveLength(0);
  });
});

// ── Malformed ────────────────────────────────────────────────────────────────

describe("verifyEntraUserToken: malformed", () => {
  test("AS-023: an unparseable JWS is signature-rejected{malformed}, with no key fetch", async () => {
    const jwks = fakeJwks({ kind: "publish", keys: [] });
    const resolver = createEntraJwks(jwks.transport);
    const payload = b64url(JSON.stringify(CLAIMS));

    for (const token of [
      "a.b.c",
      "not-a-jwt",
      `${b64url("not json")}.${payload}.c2ln`,
      `${b64url(JSON.stringify(["RS256"]))}.${payload}.c2ln`,
      `${b64url(JSON.stringify({ typ: "JWT" }))}.${payload}.c2ln`,
    ]) {
      expect(await verifyEntraUserToken(stepFor(token), resolver, never())).toEqual({
        kind: "signature-rejected",
        reason: "malformed",
      });
    }
    expect(jwks.calls).toHaveLength(0);
  });

  test("AS-023: a well-signed payload that is not JSON is signature-rejected{malformed}", async () => {
    const entra = await keySigner("entra-1");
    const resolver = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);
    const token = await new CompactSign(new TextEncoder().encode("not json"))
      .setProtectedHeader({ alg: "RS256", kid: entra.kid })
      .sign(entra.privateKey);

    expect(await verifyEntraUserToken(stepFor(token), resolver, never())).toEqual({
      kind: "signature-rejected",
      reason: "malformed",
    });
  });

  test("FR-008: a well-signed JSON payload that is not an object is passed on as claims for the validator to refuse", async () => {
    const entra = await keySigner("entra-1");
    const resolver = createEntraJwks(fakeJwks({ kind: "publish", keys: [entra.jwk] }).transport);
    const token = await new CompactSign(new TextEncoder().encode("[1,2]"))
      .setProtectedHeader({ alg: "RS256", kid: entra.kid })
      .sign(entra.privateKey);

    expect(await verifyEntraUserToken(stepFor(token), resolver, never())).toEqual({
      kind: "signature-verified",
      claims: [1, 2],
    });
  });
});

// ── Keys: the tenant's URL, the transport, caching and rotation ──────────────

describe("verifyEntraUserToken: the tenant's signing keys", () => {
  test("FR-008: keys are fetched from jwksUriFor(step.expect.tenant) through the injected transport, once per tenant", async () => {
    const entra = await keySigner("entra-1");
    const jwks = fakeJwks({ kind: "publish", keys: [entra.jwk] });
    const resolver = createEntraJwks(jwks.transport);
    const token = await sign(entra);

    for (let i = 0; i < 3; i += 1) {
      expect((await verifyEntraUserToken(stepFor(token), resolver, never())).kind).toBe("signature-verified");
    }
    expect((await verifyEntraUserToken(stepFor(token, OTHER_TENANT), resolver, never())).kind).toBe("signature-verified");

    expect(jwks.calls).toEqual([jwksUriFor(TENANT), jwksUriFor(OTHER_TENANT)]);
  });

  test("FR-008: concurrent cold verifications share one key fetch (single flight)", async () => {
    const entra = await keySigner("entra-1");
    const jwks = fakeJwks({ kind: "publish", keys: [entra.jwk] });
    const resolver = createEntraJwks(jwks.transport);
    const token = await sign(entra);

    const presentations = await Promise.all(
      Array.from({ length: 8 }, () => verifyEntraUserToken(stepFor(token), resolver, never())),
    );

    expect(presentations.every((p) => p.kind === "signature-verified")).toBe(true);
    expect(jwks.calls).toHaveLength(1);
  });

  test("FR-008: the resolver for a tenant URL is built once and reused", async () => {
    const resolver = createEntraJwks(fakeJwks({ kind: "publish", keys: [] }).transport);
    const [first, second] = await Promise.all([resolver(jwksUriFor(TENANT)), resolver(jwksUriFor(TENANT))]);
    expect(first).toBe(second);
    expect(await resolver(jwksUriFor(OTHER_TENANT))).not.toBe(first);
  });

  test("FR-008: key rotation — a token under a newly published kid verifies after a refetch; a retired key is refused", async () => {
    const before = await keySigner("entra-2025");
    const after = await keySigner("entra-2026");
    const jwks = fakeJwks({ kind: "publish", keys: [before.jwk] });
    const resolver = createEntraJwks(jwks.transport);
    const start = Date.now();

    expect((await verifyEntraUserToken(stepFor(await sign(before)), resolver, never())).kind).toBe("signature-verified");
    expect(jwks.calls).toHaveLength(1);

    jwks.answer({ kind: "publish", keys: [after.jwk] });
    setSystemTime(new Date(start + 31_000));

    expect((await verifyEntraUserToken(stepFor(await sign(after)), resolver, never())).kind).toBe("signature-verified");
    expect(jwks.calls).toHaveLength(2);
    expect(await verifyEntraUserToken(stepFor(await sign(before)), resolver, never())).toEqual({
      kind: "signature-rejected",
      reason: "signature",
    });
  });

  test("FR-008: repeated unknown-kid tokens inside the refetch cooldown fetch the JWKS once; the next after it refetches once", async () => {
    const entra = await keySigner("entra-1");
    const unknown = await keySigner("unpublished");
    const jwks = fakeJwks({ kind: "publish", keys: [entra.jwk] });
    const resolver = createEntraJwks(jwks.transport);
    const start = Date.now();
    setSystemTime(new Date(start));
    const flood = await sign(unknown);

    for (let i = 0; i < 5; i += 1) {
      expect(await verifyEntraUserToken(stepFor(flood), resolver, never())).toEqual({
        kind: "signature-rejected",
        reason: "signature",
      });
    }
    expect(jwks.calls).toEqual([jwksUriFor(TENANT)]);

    setSystemTime(new Date(start + 31_000));
    expect(await verifyEntraUserToken(stepFor(flood), resolver, never())).toEqual({
      kind: "signature-rejected",
      reason: "signature",
    });
    expect(jwks.calls).toEqual([jwksUriFor(TENANT), jwksUriFor(TENANT)]);
  });
});

// ── Outages and aborts are not verdicts ──────────────────────────────────────

describe("verifyEntraUserToken: infrastructure faults", () => {
  test("NFR-020: a JWKS outage rejects the call, never a token verdict, and the next call recovers", async () => {
    const entra = await keySigner("entra-1");
    const token = await sign(entra);

    for (const outage of [
      { kind: "network-failure" },
      { kind: "status", status: 503 },
      { kind: "document", json: { keys: "not-an-array" } },
    ] as const) {
      const jwks = fakeJwks(outage);
      const resolver = createEntraJwks(jwks.transport);

      await expect(verifyEntraUserToken(stepFor(token), resolver, never())).rejects.toBeDefined();

      jwks.answer({ kind: "publish", keys: [entra.jwk] });
      expect((await verifyEntraUserToken(stepFor(token), resolver, never())).kind).toBe("signature-verified");
    }
  });

  test("NFR-020: an already aborted call rejects with the signal's reason and fetches nothing", async () => {
    const entra = await keySigner("entra-1");
    const jwks = fakeJwks({ kind: "publish", keys: [entra.jwk] });
    const reason = new Error("client went away");

    await expect(
      verifyEntraUserToken(stepFor(await sign(entra)), createEntraJwks(jwks.transport), AbortSignal.abort(reason)),
    ).rejects.toBe(reason);
    expect(jwks.calls).toHaveLength(0);
  });

  test("NFR-020: an abort while the key fetch hangs rejects the call promptly with the signal's reason", async () => {
    const entra = await keySigner("entra-1");
    const jwks = fakeJwks({ kind: "hang" });
    const controller = new AbortController();
    const reason = new Error("deadline");

    const pending = verifyEntraUserToken(stepFor(await sign(entra)), createEntraJwks(jwks.transport), controller.signal);
    setTimeout(() => controller.abort(reason), 5);

    await expect(pending).rejects.toBe(reason);
    expect(jwks.calls).toHaveLength(1);
  });
});
