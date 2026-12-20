/**
 * The live, JWKS-backed `VerifyRealmJwt` port (`domain/auth.ts`). Verifies a realm
 * JWT's signature against the realm's published keys and brands the claims with
 * `markSignatureVerified`, the single trust boundary producing `SignatureVerifiedClaims`.
 *
 * `jose.jwtVerify` checks signature, algorithm and `exp`/`nbf` (with clock tolerance)
 * but gets no `issuer`/`audience`: realm issuer/audience policy, strict application-clock
 * checks and defensive claim parsing stay in pure `validateRealmJwtClaims`
 * (`domain/jwt-validation.ts`).
 *
 * Fails closed and never throws (NFR-020): bad signature or token → `invalid` (401);
 * JWKS fetch failure → `unavailable` (503, retriable), so a key-rotation window never
 * looks like a forged token. Mirrors the Bot Framework verifier (`hitl/adapters/bot/verify.ts`).
 *
 * @satisfies FR-003, AD-4, NFR-020
 */

import { lazyJwks, type JwksResolver } from "./lazy-jwks.js";
import { ok, err } from "@fuguejs/framework";
import { markSignatureVerified, type RealmJwtClaims } from "../domain/auth.js";
import type { JwtVerifyError, VerifyRealmJwt } from "../domain/auth.js";

/**
 * Asymmetric-only allowlist: defence in depth against `alg:none`/HS256 confusion,
 * rather than trusting the JWKS resolver never to hand back a symmetric key.
 */
const REALM_TOKEN_ALGS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"] as const;

const CLOCK_TOLERANCE = "60s";

interface RealmJwtVerifierConfig {
  /** Keys are fetched from `<issuer>/protocol/openid-connect/certs` (Keycloak) unless `jwksUri` is set. */
  readonly issuer: string;
  /**
   * Explicit JWKS endpoint, used verbatim, e.g. an in-cluster route while `iss` is the
   * public route. Safe because `iss` is checked by `validateRealmJwtClaims`, not here.
   */
  readonly jwksUri?: string;
}

/**
 * Classify a `jose.jwtVerify` failure as infra (`unavailable`) or a token fault
 * (`invalid`). `createRemoteJWKSet` fetches lazily inside `jwtVerify`, so JWKS outages
 * surface here. Only clear infra signals map to `unavailable`. Mirrors the Bot verifier.
 */
export const classifyRealmJoseError = (e: unknown): JwtVerifyError["kind"] => {
  const code = (e as { code?: unknown })?.code;
  const name = (e as { name?: unknown })?.name;
  const message = e instanceof Error ? e.message : String(e);
  const isJwksFault =
    code === "ERR_JWKS_TIMEOUT" ||
    code === "ERR_JWKS_NO_MATCHING_KEY" ||
    name === "JWKSTimeout" ||
    // jose reloads the JWKS before throwing this, so it means a key-rotation window.
    name === "JWKSNoMatchingKey" ||
    // A broken keyset from a botched rotation is misconfig, not forgery.
    code === "ERR_JWKS_INVALID" ||
    name === "JWKSInvalid";
  // A non-200 or unparseable JWKS response is a bare JOSEError whose only signal is
  // the English message. Fragile across jose versions: jose is pinned and regression
  // tests guard it.
  const isJwksFetchMessage =
    /expected 200 ok from the json web key set|failed to parse the json web key set/i.test(message);
  // Node/undici reject a failed fetch with a TypeError; Bun with an Error carrying a socket `code`.
  const isBunSocketCode =
    code === "ConnectionRefused" ||
    code === "ConnectionClosed" ||
    code === "FailedToOpenSocket" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT";
  const isFetchFailure =
    e instanceof TypeError ||
    isBunSocketCode ||
    /fetch failed|unable to connect|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timed? ?out/i.test(message);
  return isJwksFault || isJwksFetchMessage || isFetchFailure ? "unavailable" : "invalid";
};

/** Keycloak's JWKS endpoint for an issuer, tolerating trailing slashes. */
export const realmJwksUri = (issuer: string): string =>
  `${issuer.replace(/\/+$/, "")}/protocol/openid-connect/certs`;

/**
 * The JWKS set is created on first verify (construction never touches the network)
 * and cached; jose refreshes keys on rotation.
 */
export const createRealmJwtVerifier = (config: RealmJwtVerifierConfig): VerifyRealmJwt => {
  const jwksUri = config.jwksUri ?? realmJwksUri(config.issuer);

  const getJwks = lazyJwks(async () => {
    const jose = await import("jose");
    return jose.createRemoteJWKSet(new URL(jwksUri)) as unknown as JwksResolver;
  });

  return async (token: string) => {
    let jwks: (p: unknown, t: unknown) => Promise<unknown>;
    try {
      jwks = await getJwks();
    } catch (e) {
      return err({
        kind: "unavailable",
        reason: `realm JWKS unavailable: ${e instanceof Error ? e.message : String(e)}`,
      } satisfies JwtVerifyError);
    }

    try {
      const jose = await import("jose");
      const { payload } = await jose.jwtVerify(token, jwks as never, {
        algorithms: [...REALM_TOKEN_ALGS],
        clockTolerance: CLOCK_TOLERANCE,
      });
      // The brand attests the signature only; the pure validator re-parses every claim.
      return ok(markSignatureVerified(payload as Record<string, unknown> as unknown as RealmJwtClaims));
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return err({ kind: classifyRealmJoseError(e), reason } satisfies JwtVerifyError);
    }
  };
};
