/**
 * Test-only claims challenges (ADR-0111), each read through the client's own
 * parser `claimsChallengeOf`, never cast: a value a suite holds is one the
 * client could have read from the host.
 *
 *   - MFA_CLAIMS: a Conditional Access policy-id challenge (a policy requiring MFA).
 *   - CONTEXT_CLAIMS: an authentication-context challenge.
 *   - claimsRequestArb: a claims request in the shape, as JSON data.
 *   - claimsChallengeArb: the challenges those requests read as, within the bounds.
 */

import * as fc from "fast-check";
import { claimsChallengeOf, type ClaimsChallenge } from "../../claims-challenge.js";

/** The challenge `text` reads as; a fixture that does not read is a broken test. */
const challengeOf = (text: string): ClaimsChallenge => {
  const challenge = claimsChallengeOf(text);
  if (challenge === undefined) throw new Error(`fixture is no claims challenge: ${text}`);
  return challenge;
};

export const MFA_CLAIMS: ClaimsChallenge = challengeOf('{"access_token":{"capolids":{"essential":true,"values":["c4b6ea1c-1a5c-4f5d-8a3e-0e2f7c3b9d11"]}}}');

export const CONTEXT_CLAIMS: ClaimsChallenge = challengeOf('{"access_token":{"acrs":{"essential":true,"value":"c1"}}}');

const claimValueArb = fc.stringMatching(/^[A-Za-z0-9._:-]{1,24}$/);
const claimNameArb = fc.stringMatching(/^[a-z][a-z0-9_]{0,12}$/);
const claimRequestArb = fc.oneof(
  fc.constant(null),
  fc.record({ essential: fc.boolean(), value: claimValueArb, values: fc.array(claimValueArb, { minLength: 1, maxLength: 4 }) }, { requiredKeys: [] }),
);
const tokenClaimsArb = fc.dictionary(claimNameArb, claimRequestArb, { minKeys: 1, maxKeys: 8 });

/** A claims request in OIDC's shape (one or both tokens, 1 to 8 claims each), as JSON data. Its JSON text may still exceed the 2048-character bound, so a caller that needs a challenge filters on the text's length (as `claimsChallengeArb` does by reading it). */
export const claimsRequestArb = fc
  .record({ access_token: tokenClaimsArb, id_token: tokenClaimsArb }, { requiredKeys: [] })
  .filter((request) => request.access_token !== undefined || request.id_token !== undefined);

/** A claims challenge as the client reads one: a request in the shape, its text through `claimsChallengeOf`, never cast. */
export const claimsChallengeArb: fc.Arbitrary<ClaimsChallenge> = claimsRequestArb
  .map((request) => claimsChallengeOf(JSON.stringify(request)))
  .filter((challenge): challenge is ClaimsChallenge => challenge !== undefined);
