/**
 * MSAL.js as the EntraUserTokens port (ADR-0110): the user's Entra token for
 * one agent's audience, silently whenever Entra already knows the user.
 *
 * In order, each step taken only when the one before cannot answer without
 * the user:
 *   1. The realm user's cached account (`accountFor`): acquireTokenSilent,
 *      from MSAL's cache or with its refresh token, so every agent after the
 *      first costs no Entra round trip a user could see. A `fresh` request
 *      (re-authorization) always redeems the refresh token, never the held
 *      access token.
 *   2. No such account, or its silent attempt needed the user: ssoSilent,
 *      a hidden-iframe authorize request with `prompt=none` that rides the
 *      Entra session the Keycloak-brokered sign-in left. A browser that
 *      blocks third-party cookies blocks it.
 *   3. The fallback the app chose: `redirect` (a full-page round trip to
 *      Entra; with a session it returns at once, without one the user signs
 *      in), `popup` (the same in a window; call it from a click), or `none`
 *      (answer interaction-required and let the app decide).
 *
 * A presentation that names claims (a Conditional Access step-up, ADR-0111)
 * sends them with every step: MSAL then skips its cache, and Entra asks the
 * user for exactly the missing step, silently when the session already
 * satisfies it.
 *
 * Every token handed back is checked to be the realm user's account; another
 * account's token is never returned, since the host refuses it, and a blank
 * one is refused (`acquisition-failed`, `blank-token`). A fault names
 * MSAL's error code, never its message.
 *
 * The app owns the PublicClientApplication: it initializes it and calls
 * handleRedirectPromise once on page load, as MSAL requires, so a redirect
 * fallback's token lands in the cache before the app asks again.
 */

import { InteractionRequiredAuthError, type AccountInfo, type AuthenticationResult, type IPublicClientApplication } from "@azure/msal-browser";
import { match } from "ts-pattern";
import { entraUserToken, type EntraUserToken } from "./entra.js";
import { accountFor, type RealmIdentity } from "./realm-identity.js";
import { err, type Result } from "./result.js";
import type { EntraUserTokens, UserTokenFault } from "./user-tokens.js";

/** What the adapter does when no silent path answers. */
export type InteractiveFallback = "redirect" | "popup" | "none";

export type MsalUserTokensOptions = {
  readonly fallback: InteractiveFallback;
  /**
   * The realm user's Entra sign-in name, when the app knows it: sent as
   * the login hint, it picks the right session when the browser holds several.
   */
  readonly loginHint?: (identity: RealmIdentity) => string | undefined;
};

/** The part of MSAL's PublicClientApplication the adapter calls. */
export type MsalClient = Pick<IPublicClientApplication, "getAllAccounts" | "acquireTokenSilent" | "ssoSilent" | "acquireTokenPopup" | "acquireTokenRedirect">;

/**
 * The error codes that mean "Entra needs the user": the interaction-required
 * family, and a silent iframe that never answered or was refused its cookies.
 * Every other failure is reported as it is.
 */
const NEEDS_USER: ReadonlySet<string> = new Set([
  "interaction_required",
  "login_required",
  "consent_required",
  "no_tokens_found",
  "native_account_unavailable",
  "monitor_window_timeout",
  "timed_out",
  "silent_sso_error",
]);

/** How an MSAL attempt ended without a result: Entra needs the user, or a failure with its code. */
export type AttemptFault = { readonly kind: "needs-user" } | { readonly kind: "failed"; readonly code: string };

/** How one MSAL attempt ended: its result, or why not. */
type Attempt<T> = { readonly kind: "result"; readonly result: T } | AttemptFault;

/** An MSAL throw, classified by its error code. Pure. */
export const attemptFault = (thrown: unknown): AttemptFault => {
  if (thrown instanceof InteractionRequiredAuthError) return { kind: "needs-user" };
  const code = typeof thrown === "object" && thrown !== null && "errorCode" in thrown && typeof thrown.errorCode === "string" ? thrown.errorCode : "unknown";
  return NEEDS_USER.has(code) ? { kind: "needs-user" } : { kind: "failed", code };
};

const attempt = async <T>(step: () => Promise<T>): Promise<Attempt<T>> => {
  try {
    return { kind: "result", result: await step() };
  } catch (thrown) {
    return attemptFault(thrown);
  }
};

/** A result's token, when it was issued to the realm user's account. */
const tokenOf = (result: AuthenticationResult, identity: RealmIdentity) => {
  const account: AccountInfo | null = result.account;
  return account !== null && accountFor([account], identity) !== undefined ? entraUserToken(result.accessToken) : err<UserTokenFault>({ kind: "account-mismatch" });
};

/** An attempt that ended without a result, as the port's fault. */
const faultOf = (ended: AttemptFault): UserTokenFault =>
  ended.kind === "needs-user" ? { kind: "interaction-required" } : { kind: "acquisition-failed", code: ended.code };

export const msalUserTokens =
  (msal: MsalClient, options: MsalUserTokensOptions): EntraUserTokens =>
  async ({ presentation, identity, freshness }) => {
    const request = {
      scopes: [presentation.scope],
      authority: `https://login.microsoftonline.com/${presentation.tenant}`,
      ...(presentation.claims === undefined ? {} : { claims: presentation.claims }),
    };
    const hint = options.loginHint?.(identity);
    const hinted = hint === undefined ? request : { ...request, loginHint: hint };

    const account = accountFor(msal.getAllAccounts(), identity);
    if (account !== undefined) {
      // A fresh token skips the access token MSAL holds: its refresh token asks Entra, which refuses one revoked since.
      const cached = await attempt(() => msal.acquireTokenSilent({ ...request, account, forceRefresh: freshness === "fresh" }));
      if (cached.kind === "result") return tokenOf(cached.result, identity);
      if (cached.kind === "failed") return err(faultOf(cached));
    }

    const sso = await attempt(() => msal.ssoSilent(hinted));
    if (sso.kind === "result") return tokenOf(sso.result, identity);
    if (sso.kind === "failed") return err(faultOf(sso));

    return match(options.fallback)
      .returnType<Promise<Result<EntraUserToken, UserTokenFault>>>()
      .with("none", async () => err({ kind: "interaction-required" }))
      .with("popup", async () => {
        const popup = await attempt(() => msal.acquireTokenPopup(hinted));
        return popup.kind === "result" ? tokenOf(popup.result, identity) : err(faultOf(popup));
      })
      .with("redirect", async () => {
        // Resolves as the page starts to leave: the token arrives through handleRedirectPromise on return.
        const left = await attempt(() => msal.acquireTokenRedirect(hinted));
        return left.kind === "result" ? err({ kind: "redirecting" }) : err(faultOf(left));
      })
      .exhaustive();
  };
