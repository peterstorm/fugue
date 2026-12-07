/**
 * The port a client gets its Entra user tokens through: one token for one
 * Delegated Presentation, for the Entra account that is the realm user. The
 * MSAL adapter (`./msal`) is the production implementation; a test passes a
 * function.
 */

import type { EntraUserToken } from "./entra.js";
import type { RealmIdentity } from "./realm-identity.js";
import type { DelegatedPresentation } from "./requirement.js";
import type { Result } from "./result.js";

/**
 * How recent the token must be. `cached`: any unexpired token for the
 * presentation will do (starting a run). `fresh`: a token Entra issues now,
 * never one held from before (re-authorizing: the host refused what the
 * earlier token led to, and a token issued before a revocation or a policy
 * change would only be refused again).
 */
export type TokenFreshness = "cached" | "fresh";

export type UserTokenRequest = { readonly presentation: DelegatedPresentation; readonly identity: RealmIdentity; readonly freshness: TokenFreshness };

/** Why no user token was handed back. None carries a token, a claim value or a library's error message. */
export type UserTokenFault =
  /** No Entra session the silent paths could use, and the app chose no interactive fallback. */
  | { readonly kind: "interaction-required" }
  /** The page is navigating to Entra for the token; the run starts once the app is back and asks again. */
  | { readonly kind: "redirecting" }
  /** The Entra session belongs to another account than the realm user's: the host would refuse its token. */
  | { readonly kind: "account-mismatch" }
  /** The library failed otherwise; `code` is its error code. */
  | { readonly kind: "acquisition-failed"; readonly code: string };

export type EntraUserTokens = (request: UserTokenRequest) => Promise<Result<EntraUserToken, UserTokenFault>>;
