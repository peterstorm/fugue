/**
 * The claims a user's next Entra token must carry (ADR-0111): Entra's answer
 * when Conditional Access refused what the user's token led to, which the
 * host hands back parsed and bounded. Passed to MSAL as `claims`, it makes
 * Entra prompt for exactly the missing step (an MFA approval, an
 * authentication context).
 *
 * Read with the host's own bounds (`parseClaimsChallenge` in the framework),
 * so this browser package needs no framework runtime; the golden wire test
 * and the shared agreement corpus (`__tests__/fixtures/claims-agreement.json`,
 * every bound's edge included) keep the two readings together. Pure; never
 * throws.
 */

import { z } from "zod";

declare const brand: unique symbol;

/** A claims challenge read by {@link claimsChallengeOf}: JSON text within the host's bounds. Only that reading mints one. */
export type ClaimsChallenge = string & { readonly [brand]: void };

/** The longest claims text read, in characters. */
const MAX_LENGTH = 2048;

const ClaimValue = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ClaimRequest = z
  .strictObject({ essential: z.boolean().optional(), value: ClaimValue.optional(), values: z.array(ClaimValue).min(1).max(16).optional() })
  .nullable();
const ClaimRequests = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), ClaimRequest).refine((claims) => {
  const count = Object.keys(claims).length;
  return count >= 1 && count <= 8;
});
const ClaimsRequest = z
  .strictObject({ access_token: ClaimRequests.optional(), id_token: ClaimRequests.optional() })
  .refine((request) => request.access_token !== undefined || request.id_token !== undefined);

/** The challenge in `text`, written out from its parsed form; `undefined` when it is not one within the bounds. */
export const claimsChallengeOf = (text: string): ClaimsChallenge | undefined => {
  if (text.length > MAX_LENGTH) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined; // not JSON: no challenge
  }
  const parsed = ClaimsRequest.safeParse(json);
  return parsed.success ? (JSON.stringify(parsed.data) as ClaimsChallenge) : undefined;
};

/** A claims challenge on the wire: a string the host wrote with `parseClaimsChallenge`, read again. */
export const ClaimsChallengeWire = z.string().transform((text, context) => {
  const challenge = claimsChallengeOf(text);
  if (challenge !== undefined) return challenge;
  context.addIssue({ code: "custom", message: "not a claims challenge" });
  return z.NEVER;
});
