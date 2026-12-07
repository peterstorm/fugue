// `ClaimsChallenge` — the claims Entra asks a new user token to carry before
// it grants a delegated token (ADR-0111): a Conditional Access policy the
// user's token did not satisfy (MFA, an authentication context), or a
// continuous-access-evaluation revocation. The client passes it to MSAL as the
// `claims` request parameter, and the user's next token carries what Entra
// asked for.
//
// It is the one value from an identity provider's error that leaves the host
// (INV-3's bounded exception), so it is never copied: the text is parsed into
// OIDC's claims-request shape, bounded, and written out again from the parsed
// data. Its shape (OpenID Connect Core §5.5):
//
//   { "access_token" | "id_token": { <claim>: null | { essential?, value?, values? } } }
//
// Bounds: at most CLAIMS_CHALLENGE_MAX_LENGTH characters of text; a claim name
// is a letter then up to 63 letters, digits or underscores; at most 8 claims
// per token; a value is 1 to 128 characters of letters, digits and `._:-`
// (policy ids, `c1`-style authentication contexts, `nbf` instants, cp1); at
// most 16 values per claim. Anything else is no challenge: the client then
// re-authorizes as it would without one, with a plain interactive sign-in.

import { z } from "zod";

declare const __claimsChallengeBrand: unique symbol;

/** A claims challenge parsed and written out again by {@link parseClaimsChallenge}: JSON text within the bounds. */
export type ClaimsChallenge = string & { readonly [__claimsChallengeBrand]: void };

/** The longest claims text read, in characters; a longer one is no challenge. */
export const CLAIMS_CHALLENGE_MAX_LENGTH = 2048;

const CLAIM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ClaimValue = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const ClaimRequest = z
  .strictObject({
    essential: z.boolean().optional(),
    value: ClaimValue.optional(),
    values: z.array(ClaimValue).min(1).max(16).optional(),
  })
  .nullable();

const ClaimRequests = z
  .record(z.string().regex(CLAIM_NAME), ClaimRequest)
  .refine((claims) => {
    const count = Object.keys(claims).length;
    return count >= 1 && count <= 8;
  });

const ClaimsRequest = z
  .strictObject({ access_token: ClaimRequests.optional(), id_token: ClaimRequests.optional() })
  .refine((request) => request.access_token !== undefined || request.id_token !== undefined);

/**
 * The challenge in `text`, written out again from its parsed form, or
 * `undefined` when `text` is not a claims request within the bounds. Pure;
 * never throws. Idempotent: a challenge it returns parses to itself.
 */
export const parseClaimsChallenge = (text: string): ClaimsChallenge | undefined => {
  if (text.length > CLAIMS_CHALLENGE_MAX_LENGTH) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined; // not JSON: no challenge
  }
  const parsed = ClaimsRequest.safeParse(json);
  return parsed.success ? (JSON.stringify(parsed.data) as ClaimsChallenge) : undefined;
};

/**
 * A claims challenge on the wire (a persisted cause, a stored run status, a
 * refusal snapshot): a string `parseClaimsChallenge` accepts, read as the
 * challenge it writes out again. Anything else fails the parse, so only the
 * bounded shape survives recovery.
 */
export const claimsChallengeSchema: z.ZodType<ClaimsChallenge, string> = z.string().transform((text, context) => {
  const challenge = parseClaimsChallenge(text);
  if (challenge !== undefined) return challenge;
  context.addIssue({ code: "custom", message: "not a claims challenge" });
  return z.NEVER;
});

/**
 * A refusal's claims challenge as an own `claims` key, or no key at all.
 * `isFrameworkError` compares an error's own data exactly, so a value that
 * carries no challenge must never hold an own `claims: undefined`: spread this
 * in instead of writing the key.
 */
export const claimsField = (claims: ClaimsChallenge | undefined): { readonly claims?: ClaimsChallenge } =>
  claims === undefined ? {} : { claims };
