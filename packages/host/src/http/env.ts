/**
 * The Hono context shape every host route shares. It lives in a leaf, not in
 * the composition root `router.ts`, so handlers never import the router back
 * (no import cycle). Nothing here may import from `router.ts` or a handler.
 */
import type { AuthIdentity } from "../domain/auth.js";
import type { HostState } from "../domain/host-state.js";

export type HostEnv = {
  Variables: {
    hostState: HostState;
    authIdentity: AuthIdentity;
  };
};

/**
 * The narrower context the auth middleware alone establishes, for apps that
 * mount it without a host (no `hostState`).
 */
export type AuthEnv = {
  Variables: {
    authIdentity: AuthIdentity;
  };
};
