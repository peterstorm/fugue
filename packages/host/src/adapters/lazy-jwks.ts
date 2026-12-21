/**
 * Lazy, single-flight JWKS resolver with reset-on-failure, shared by the JWT
 * verifiers (Bot Framework `hitl/adapters/bot/verify.ts`, realm, Entra user token).
 *
 *   - Single flight: the promise is cached, so concurrent cold-cache requests share
 *     one construction instead of stampeding the identity provider.
 *   - Reset on failure: a rejected build clears the cache; caching the rejection
 *     would wedge the verifier after a transient outage.
 */

/** Typed structurally because `jose` is imported dynamically, kept out of hosts that never verify a JWT. */
export type JwksResolver = (protectedHeader: unknown, token: unknown) => Promise<unknown>;

/** A build failure surfaces as a rejection; the thunk never throws synchronously. */
export const lazyJwks = (build: () => Promise<JwksResolver>): (() => Promise<JwksResolver>) => {
  let pending: Promise<JwksResolver> | null = null;
  return () => {
    if (pending === null) {
      pending = build().catch((error: unknown) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
};
