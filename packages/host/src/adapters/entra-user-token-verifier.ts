/**
 * The Entra user token's signature check (AD-7, FR-008) and the tenant signing-key
 * resolver it reads through.
 *
 * verifyEntraUserToken takes only a verify-delegated step, so no other path can
 * reach Entra's keys. It checks the compact JWS against jwksUriFor(tenant), RS256
 * only, and answers with claims, never the token:
 *
 *   - signature-verified{claims}: the payload parsed as JSON, otherwise unchecked.
 *     All claim policy, expiry included, is validateEntraUserTokenClaims's; this is
 *     compactVerify, not jwtVerify, so no temporal check pre-empts the validator's order.
 *   - signature-rejected{malformed}: an unparseable JWS or non-JSON payload.
 *   - signature-rejected{signature}: a non-RS256 algorithm, an unpublished key, or a
 *     signature that does not verify.
 *
 * A key-fetch fault or an abort is not a verdict on the token: the call rejects and
 * the shell answers it as an outage.
 *
 * createEntraJwks keeps one jose remote key set per JWKS URL (via lazyJwks), fetching
 * only through the injected transport; jose refetches on an unknown kid, so rotation
 * goes through the same transport.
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

/** Every other algorithm is refused before any key is read. */
const ALGORITHMS = ["RS256"];

type Jose = typeof import("jose");
type Rejection = Extract<DelegatedPresentation, { readonly kind: "signature-rejected" }>["reason"];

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

/** Undefined for a fault that is not the token's. */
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
