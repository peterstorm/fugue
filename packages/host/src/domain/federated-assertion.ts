/**
 * inspectFederatedAssertion — the realm assertion's grants, proven before any
 * Entra egress (AD-4, AS-003, FR-001).
 *
 * Pure: decode the minted assertion's payload and require `aud` ∋
 * api://AzureADTokenExchange, `scope` ∋ entra-exchange and `scope` ∋ the
 * capability. The assertion comes from our own token endpoint over TLS, so
 * this is a sanity check of what the realm granted, not a trust decision: the
 * signature is Entra's to verify. Refused naming every missing grant,
 * entra-exchange first; an absent exchange audience is the missing
 * entra-exchange grant, and an undecodable payload proves neither.
 *
 * The only FederatedAssertion builder. The accepted token is held as a
 * RedactedSecret and no refusal carries it (FR-022).
 */

import { err, ok } from "@fuguejs/framework";
import { z } from "zod";
import type { FederatedAssertion, FederationGrant, InspectFederatedAssertionFn } from "./capability-authority-contract.js";
import { redactSecret } from "./redacted-secret.js";
import type { AdmittedCapability } from "./run-authority-contract.js";

/** The audience a federated assertion must carry for Entra's token exchange. */
const ENTRA_EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";
/** The realm scope token of the Entra-exchange grant. */
const ENTRA_EXCHANGE_SCOPE = "entra-exchange";

// ── Payload decoding ─────────────────────────────────────────────────────────

/** One compact-serialization segment: non-empty, base64url alphabet only, unpadded. */
const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** The decoded JSON payload of a three-segment compact JWT, or undefined when it has none. */
const payloadOf = (jwt: string): unknown => {
  const segments = jwt.split(".");
  const [, payload = ""] = segments;
  // A base64url length of 1 mod 4 encodes no whole byte: it is not a payload.
  if (segments.length !== 3 || !segments.every((s) => SEGMENT.test(s)) || payload.length % 4 === 1) return undefined;
  try {
    const raw: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return raw;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** A claim of the wrong type proves nothing: it reads as no value. */
const audienceSchema = z
  .union([z.string().transform((aud) => [aud]), z.array(z.unknown()).transform((auds) => auds.filter((a) => typeof a === "string"))])
  .catch([]);
const scopeSchema = z
  .string()
  .transform((scope) => scope.split(" ").filter((token) => token.length > 0))
  .catch([]);
const claimsSchema = z.object({ aud: audienceSchema, scope: scopeSchema });

/** What a payload proves: its audiences and scope tokens, both empty when it is undecodable. */
const grantedOf = (jwt: string): { readonly audiences: readonly string[]; readonly scopes: readonly string[] } => {
  const claims = claimsSchema.safeParse(payloadOf(jwt));
  return claims.success ? { audiences: claims.data.aud, scopes: claims.data.scope } : { audiences: [], scopes: [] };
};

// ── Inspection ───────────────────────────────────────────────────────────────

/** The one builder: the brand records that both grants and the exchange audience were proven for `capability`. */
const federatedAssertionOf = (jwt: string, capability: AdmittedCapability): FederatedAssertion =>
  ({ token: redactSecret(jwt), capability }) as FederatedAssertion;

export const inspectFederatedAssertion: InspectFederatedAssertionFn = (jwt, capability) => {
  const { audiences, scopes } = grantedOf(jwt);
  const exchangeGranted = audiences.includes(ENTRA_EXCHANGE_AUDIENCE) && scopes.includes(ENTRA_EXCHANGE_SCOPE);
  const missing: readonly FederationGrant[] = [
    ...(exchangeGranted ? [] : [{ kind: "entra-exchange" } as const]),
    ...(scopes.includes(capability.name) ? [] : [{ kind: "capability", capability } as const]),
  ];
  const [first, ...rest] = missing;
  return first === undefined ? ok(federatedAssertionOf(jwt, capability)) : err({ kind: "grant-missing", grants: [first, ...rest] });
};
