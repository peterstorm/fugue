/**
 * Test-only claims challenges (ADR-0111), each built through the production
 * parser `parseClaimsChallenge`, never cast: a value a suite holds is one the
 * host could have read from Entra.
 *
 *   - CA_CLAIMS_TEXT: Entra's text for a Conditional Access step-up (the
 *     policy-id claim a policy requiring MFA names), as it arrives in an error
 *     body; CA_CLAIMS is that text as the parser writes it out again.
 *   - claimsChallengeArb: any claims request within the bounds, through the parser.
 *   - nonChallengeArb: text the parser refuses (no JSON, no claims request, past the bound).
 */

import { CLAIMS_CHALLENGE_MAX_LENGTH, parseClaimsChallenge, type ClaimsChallenge } from "@fuguejs/framework";
import * as fc from "fast-check";

/** The challenge `text` parses to; a fixture that does not parse is a broken test. */
export const claimsChallengeOf = (text: string): ClaimsChallenge => {
  const challenge = parseClaimsChallenge(text);
  if (challenge === undefined) throw new Error(`fixture is no claims challenge: ${text}`);
  return challenge;
};

/** A Conditional Access policy id, as Entra names it in the policy-id claim. */
export const CA_POLICY_ID = "c4b6ea1c-1a5c-4f5d-8a3e-0e2f7c3b9d11";

/** Entra's `claims` text for a step-up: the access token must carry the policy's id. */
export const CA_CLAIMS_TEXT = JSON.stringify({
  access_token: { capolids: { essential: true, values: [CA_POLICY_ID] } },
});

export const CA_CLAIMS: ClaimsChallenge = claimsChallengeOf(CA_CLAIMS_TEXT);

/** A second, different challenge: an authentication context. */
export const ACRS_CLAIMS: ClaimsChallenge = claimsChallengeOf(JSON.stringify({ access_token: { acrs: { essential: true, value: "c1" } } }));

const claimNameArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,15}$/);
const claimValueArb = fc.stringMatching(/^[A-Za-z0-9._:-]{1,40}$/);

const claimRequestArb = fc.oneof(
  fc.constant(null),
  fc.record(
    {
      essential: fc.boolean(),
      value: claimValueArb,
      values: fc.array(claimValueArb, { minLength: 1, maxLength: 4 }),
    },
    { requiredKeys: [] },
  ),
);

const claimRequestsArb = fc.dictionary(claimNameArb, claimRequestArb, { minKeys: 1, maxKeys: 4 });

/** Any claims request within the bounds, as the parser writes it out again. */
export const claimsChallengeArb: fc.Arbitrary<ClaimsChallenge> = fc
  .record({ access_token: claimRequestsArb, id_token: claimRequestsArb }, { requiredKeys: [] })
  .map((request) => parseClaimsChallenge(JSON.stringify(request)))
  .filter((challenge): challenge is ClaimsChallenge => challenge !== undefined);

/** Text the parser refuses: no JSON, JSON that is no claims request, a value outside the closed set, or past the length bound. */
export const nonChallengeArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom("", "not json", "null", "[]", "{}", '{"access_token":{}}', '{"refresh_token":{"x":null}}'),
  fc.constant(JSON.stringify({ access_token: { capolids: { values: ["has space"] } } })),
  fc.constant(JSON.stringify({ access_token: { capolids: { values: ["x".repeat(CLAIMS_CHALLENGE_MAX_LENGTH)] } } })),
  fc.constant(`${CA_CLAIMS_TEXT}${" ".repeat(CLAIMS_CHALLENGE_MAX_LENGTH)}`),
  fc.string().filter((text) => parseClaimsChallenge(text) === undefined),
);
