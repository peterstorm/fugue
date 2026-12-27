/**
 * parseClaimsChallenge (ADR-0111): Entra's claims text, parsed into the
 * claims-request shape, bounded, and written out again.
 *
 *   - every request in the shape and the bounds is accepted, and written out
 *     as the same request;
 *   - what it returns parses to itself (idempotent) and stays in the bounds;
 *   - Entra's documented challenges are accepted;
 *   - anything outside the shape or the bounds is no challenge, never a throw.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { CLAIMS_CHALLENGE_MAX_LENGTH, parseClaimsChallenge } from "../types/claims-challenge.js";

const VALUE_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:-";
const NAME_TAIL = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";

const chars = (alphabet: string, minLength: number, maxLength: number): fc.Arbitrary<string> =>
  fc.array(fc.constantFrom(...alphabet), { minLength, maxLength }).map((cs) => cs.join(""));

const claimValue = chars(VALUE_CHARS, 1, 24);
const claimName = fc.tuple(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"), chars(NAME_TAIL, 0, 12)).map(([head, tail]) => head + tail);

const claimRequest = fc.oneof(
  fc.constant(null),
  fc.record(
    { essential: fc.boolean(), value: claimValue, values: fc.array(claimValue, { minLength: 1, maxLength: 4 }) },
    { requiredKeys: [] },
  ),
);

const claimRequests = fc.dictionary(claimName, claimRequest, { minKeys: 1, maxKeys: 8 });

const claimsRequest = fc
  .record({ access_token: claimRequests, id_token: claimRequests }, { requiredKeys: [] })
  .filter((request) => request.access_token !== undefined || request.id_token !== undefined);

describe("parseClaimsChallenge", () => {
  it("accepts every request in the shape and the bounds, as the same request", async () => {
    await fc.assert(
      fc.property(claimsRequest, (request) => {
        const text = JSON.stringify(request);
        fc.pre(text.length <= CLAIMS_CHALLENGE_MAX_LENGTH);
        const challenge = parseClaimsChallenge(text);
        expect(challenge).toBeDefined();
        expect(JSON.parse(challenge as string)).toEqual(JSON.parse(text));
      }),
    );
  });

  it("returns a challenge that parses to itself and stays in the bounds", async () => {
    await fc.assert(
      fc.property(fc.oneof(claimsRequest.map((r) => JSON.stringify(r)), fc.string(), fc.json()), (text) => {
        const challenge = parseClaimsChallenge(text);
        if (challenge === undefined) return;
        expect(parseClaimsChallenge(challenge)).toBe(challenge);
        expect(challenge.length).toBeLessThanOrEqual(CLAIMS_CHALLENGE_MAX_LENGTH);
      }),
    );
  });

  it("accepts Entra's documented challenges", () => {
    const documented = [
      // A Conditional Access policy the on-behalf-of request did not satisfy.
      '{"access_token":{"polids":{"essential":true,"values":["9ab03e19-ed42-4168-b6b7-7001fb3e933a"]}}}',
      '{"access_token":{"capolids":{"essential":true,"values":["c4b6ea1c-1a5c-4f5d-8a3e-0e2f7c3b9d11"]}}}',
      // An authentication context.
      '{"access_token":{"acrs":{"essential":true,"value":"c1"}}}',
      // A continuous-access-evaluation revocation.
      '{"access_token":{"nbf":{"essential":true,"value":"1702682181"}}}',
      // A claim requested with no constraint.
      '{"id_token":{"auth_time":null}}',
    ];
    for (const text of documented) expect(parseClaimsChallenge(text)).toBe(JSON.stringify(JSON.parse(text)) as never);
  });

  it("refuses anything outside the shape or the bounds, without throwing", async () => {
    const longValue = "a".repeat(129);
    const refused = [
      "",
      "not json",
      "null",
      "[]",
      '"text"',
      "{}",
      '{"access_token":{}}',
      '{"refresh_token":{"nbf":null}}',
      '{"access_token":{"nbf":null},"extra":1}',
      '{"access_token":{"nbf":{"essential":"yes"}}}',
      '{"access_token":{"nbf":{"value":"has space"}}}',
      '{"access_token":{"nbf":{"value":""}}}',
      `{"access_token":{"nbf":{"value":"${longValue}"}}}`,
      '{"access_token":{"nbf":{"values":[]}}}',
      '{"access_token":{"nbf":{"description":"text"}}}',
      '{"access_token":{"1bad":null}}',
      `{"access_token":{${Array.from({ length: 9 }, (_, i) => `"c${i}":null`).join(",")}}}`,
      `{"access_token":{"nbf":{"values":[${Array.from({ length: 17 }, () => '"v"').join(",")}]}}}`,
      `{"access_token":{"nbf":{"value":"x"}}}${" ".repeat(CLAIMS_CHALLENGE_MAX_LENGTH)}`,
    ];
    for (const text of refused) expect(parseClaimsChallenge(text)).toBeUndefined();
    await fc.assert(fc.property(fc.string(), (text) => void parseClaimsChallenge(text)));
  });
});
