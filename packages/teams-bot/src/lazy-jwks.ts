/**
 * Lazy, single-flight JWKS resolver with reset-on-failure, shared by the JWT
 * verifiers. A rejected build clears the cache so a transient outage does not
 * wedge the verifier.
 */

/** Typed structurally because `jose` is imported dynamically. */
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
