/** JWT signing for realm and Entra user tokens and realm assertions, and a fake realm signature verifier. */

import { errors, exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import type { CryptoKey, JWK } from "jose";
import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { markSignatureVerified } from "../../../domain/auth.js";
import type { RealmJwtClaims, VerifyRealmJwt } from "../../../domain/auth.js";

export type JwtClaims = Readonly<Record<string, unknown>>;

export type JwtSigner = {
  readonly kid: string;
  /** The public JSON Web Key Set a JWKS endpoint publishes for this signer: its key under its kid and each alias kid. */
  readonly jwks: { readonly keys: readonly JWK[] };
  /** Sign `claims` RS256 under this signer's key; `header.kid` overrides the advertised kid. */
  readonly sign: (claims: JwtClaims, header?: { readonly kid?: string }) => Promise<string>;
  /** Verify a token's signature against this signer's public key (no claim policy). */
  readonly verify: (token: string) => Promise<Result<JwtClaims, string>>;
};

/** A signer whose one key is published under its kid and each alias kid, so a token signed under any of them verifies. */
export const createJwtSigner = async (kid: string, aliasKids: readonly string[] = []): Promise<JwtSigner> => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const published = (publishedKid: string): JWK => ({ ...publicJwk, kid: publishedKid, alg: "RS256", use: "sig" });
  return {
    kid,
    jwks: { keys: [kid, ...aliasKids].map(published) },
    sign: (claims, header) =>
      new SignJWT({ ...claims }).setProtectedHeader({ alg: "RS256", typ: "JWT", kid: header?.kid ?? kid }).sign(privateKey),
    verify: async (token) => verifyWith(publicKey, token),
  };
};

const verifyWith = async (publicKey: CryptoKey, token: string): Promise<Result<JwtClaims, string>> => {
  try {
    const { payload } = await jwtVerify(token, publicKey, { algorithms: ["RS256"] });
    return ok(payload);
  } catch (e) {
    // Only jose's own errors are a verdict on the token; anything else is a harness fault.
    if (e instanceof errors.JOSEError) return err(e.name);
    throw e;
  }
};

/**
 * The realm signature verifier at the network edge: checks the signature
 * against the realm signer's key in-process (no JWKS fetch) and brands the
 * claims. The production claim policy (validateRealmJwtClaims) still runs in
 * the auth middleware.
 */
export const createFakeRealmVerifier = (realm: JwtSigner): VerifyRealmJwt => async (token) => {
  const verified = await realm.verify(token);
  return verified.ok
    ? ok(markSignatureVerified(verified.value as unknown as RealmJwtClaims))
    : err({ kind: "invalid", reason: verified.error });
};
