/**
 * The Entra user token's signature check (AD-7, FR-008), and the tenant
 * signing-key resolver it reads through.
 *
 * verifyEntraUserToken takes only a verify-delegated step, which pass 1 builds
 * only for a run that needs delegation on a wired delegation leg, so no other
 * path can reach Entra's keys. It checks the compact JWS against the keys at
 * jwksUriFor(step.expect.tenant), RS256 only, and answers with the claims only,
 * never the token:
 *
 *   - signature-verified{claims}: the payload, parsed as JSON and otherwise
 *     unchecked. The whole claim policy, expiry and not-before included, is
 *     validateEntraUserTokenClaims's; this is jose's compactVerify, not
 *     jwtVerify, so no temporal check here can pre-empt the validator's order.
 *   - signature-rejected{malformed}: an unparseable JWS, or a payload that is
 *     not JSON.
 *   - signature-rejected{signature}: any algorithm but RS256, a key the tenant
 *     does not publish, or a signature that does not verify.
 *
 * A key-fetch fault (transport failure, timeout, non-200, an invalid key set)
 * is not a verdict on the token: the call rejects with it, as it does with the
 * signal's reason on an abort, and the shell answers it as an outage.
 *
 * createEntraJwks builds the EntraJwks the wiring passes in: one jose remote key
 * set per JWKS URL, built once through lazyJwks (single flight, reset on
 * failure), fetching only through the injected JWKS transport. jose's remote
 * set caches the keys and refetches on an unknown kid, so a key rotation is
 * picked up through that same transport. jose is imported dynamically, as in
 * the other verifiers, so a host that never verifies a delegated token never
 * loads it.
 */

import type { FetchImplementation } from "jose";
import { jwksUriFor } from "../domain/entra-user-token.js";
import { revealSecret } from "../domain/redacted-secret.js";
import type {
  DelegatedPresentation,
  EntraJwks,
  JwksTransport,
  JwsKeyResolver,
  VerifyEntraUserTokenFn,
} from "../domain/run-authority-contract.js";
import { lazyJwks } from "./lazy-jwks.js";

/** Entra signs user tokens RS256; every other algorithm is refused before any key is read. */
const ALGORITHMS = ["RS256"];

type Jose = typeof import("jose");
type Rejection = Extract<DelegatedPresentation, { readonly kind: "signature-rejected" }>["reason"];

/** jose's fetch, answered by the JWKS transport. */
const fetchThrough =
  (transport: JwksTransport): FetchImplementation =>
  async (url, { signal }) => {
    const { status, json } = await transport(url, { signal });
    return Response.json(json, { status });
  };

export const createEntraJwks = (transport: JwksTransport): EntraJwks => {
  const keySets = new Map<string, () => Promise<JwsKeyResolver>>();
  return (jwksUri) => {
    const cached = keySets.get(jwksUri);
    if (cached !== undefined) return cached();
    const keySet = lazyJwks(async () => {
      const jose = await import("jose");
      return jose.createRemoteJWKSet(new URL(jwksUri), {
        [jose.customFetch]: fetchThrough(transport),
      }) as JwsKeyResolver;
    });
    keySets.set(jwksUri, keySet);
    return keySet();
  };
};

/** The token verdict a jose failure carries; undefined for a fault that is not the token's. */
const rejectionOf = (jose: Jose, error: unknown): Rejection | undefined => {
  const { errors } = jose;
  if (error instanceof errors.JWSInvalid) return "malformed";
  const signatureFault =
    error instanceof errors.JOSEAlgNotAllowed ||
    error instanceof errors.JOSENotSupported ||
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys ||
    error instanceof errors.JWSSignatureVerificationFailed;
  return signatureFault ? "signature" : undefined;
};

const presentationOf = (payload: Uint8Array): DelegatedPresentation => {
  try {
    const claims: unknown = JSON.parse(new TextDecoder().decode(payload));
    return { kind: "signature-verified", claims };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "signature-rejected", reason: "malformed" };
    throw error;
  }
};

const checkSignature = async (token: string, keys: JwsKeyResolver): Promise<DelegatedPresentation> => {
  const jose = await import("jose");
  try {
    const { payload } = await jose.compactVerify(token, keys as Parameters<Jose["compactVerify"]>[1], {
      algorithms: ALGORITHMS,
    });
    return presentationOf(payload);
  } catch (error) {
    const reason = rejectionOf(jose, error);
    if (reason === undefined) throw error;
    return { kind: "signature-rejected", reason };
  }
};

/** `work`, or the signal's reason as soon as it aborts. */
const untilAborted = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });

export const verifyEntraUserToken: VerifyEntraUserTokenFn = async (step, jwks, signal) => {
  signal.throwIfAborted();
  const verification = jwks(jwksUriFor(step.expect.tenant)).then((keys) => checkSignature(revealSecret(step.token), keys));
  return untilAborted(verification, signal);
};
