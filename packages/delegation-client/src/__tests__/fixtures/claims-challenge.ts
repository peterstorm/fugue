/**
 * Test-only claims challenges (ADR-0111), each read through the client's own
 * parser `claimsChallengeOf`, never cast: a value a suite holds is one the
 * client could have read from the host.
 *
 *   - MFA_CLAIMS: a Conditional Access policy-id challenge (a policy requiring MFA).
 *   - CONTEXT_CLAIMS: an authentication-context challenge.
 */

import { claimsChallengeOf, type ClaimsChallenge } from "../../claims-challenge.js";

/** The challenge `text` reads as; a fixture that does not read is a broken test. */
const challengeOf = (text: string): ClaimsChallenge => {
  const challenge = claimsChallengeOf(text);
  if (challenge === undefined) throw new Error(`fixture is no claims challenge: ${text}`);
  return challenge;
};

export const MFA_CLAIMS: ClaimsChallenge = challengeOf('{"access_token":{"capolids":{"essential":true,"values":["c4b6ea1c-1a5c-4f5d-8a3e-0e2f7c3b9d11"]}}}');

export const CONTEXT_CLAIMS: ClaimsChallenge = challengeOf('{"access_token":{"acrs":{"essential":true,"value":"c1"}}}');
