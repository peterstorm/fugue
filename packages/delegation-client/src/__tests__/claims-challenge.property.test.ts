/**
 * claimsChallengeOf: the client's reading of the claims challenge the host
 * writes (ADR-0111), with the host's bounds.
 *
 *   - what it returns parses to itself, and is the request it was given
 *   - anything outside the shape or the bounds is no challenge, never a throw
 *   - on the wire, a value that is not a challenge is refused
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { ClaimsChallengeWire, claimsChallengeOf } from "../claims-challenge.js";

const value = fc.stringMatching(/^[A-Za-z0-9._:-]{1,24}$/);
const name = fc.stringMatching(/^[a-z][a-z0-9_]{0,12}$/);
const request = fc.oneof(fc.constant(null), fc.record({ essential: fc.boolean(), value, values: fc.array(value, { minLength: 1, maxLength: 4 }) }, { requiredKeys: [] }));
const claims = fc.dictionary(name, request, { minKeys: 1, maxKeys: 8 });
const challenge = fc
  .record({ access_token: claims, id_token: claims }, { requiredKeys: [] })
  .filter((r) => r.access_token !== undefined || r.id_token !== undefined);

describe("claimsChallengeOf", () => {
  test("a request in the shape reads as itself, and its reading parses to itself", () => {
    fc.assert(
      fc.property(challenge, (r) => {
        const text = JSON.stringify(r);
        fc.pre(text.length <= 2048);
        const read = claimsChallengeOf(text);
        expect(read).toBeDefined();
        expect(JSON.parse(read as string)).toEqual(r);
        expect(claimsChallengeOf(read as string)).toBe(read as never);
      }),
    );
  });

  test("anything outside the shape or the bounds is no challenge, never a throw", () => {
    for (const text of ["", "x", "{}", "[]", '{"access_token":{}}', '{"refresh_token":{"nbf":null}}', '{"access_token":{"nbf":{"description":"d"}}}', `{"access_token":{"nbf":{"value":"${"a".repeat(129)}"}}}`]) {
      expect(claimsChallengeOf(text)).toBeUndefined();
    }
    fc.assert(fc.property(fc.string(), (text) => void claimsChallengeOf(text)));
  });

  test("on the wire, a value that is not a challenge is refused", () => {
    expect(ClaimsChallengeWire.safeParse('{"access_token":{"nbf":null}}').success).toBe(true);
    for (const raw of ["no", 1, null, { access_token: { nbf: null } }]) expect(ClaimsChallengeWire.safeParse(raw).success).toBe(false);
  });
});
