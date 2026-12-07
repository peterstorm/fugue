/**
 * MSAL, noting each step the adapter asks of it and how that step ended (a
 * result, or the error code) in the token path (src/token-path.ts). Every
 * answer and every throw passes through unchanged: tracing never alters which
 * path msalUserTokens takes.
 */

import type { MsalClient } from "@fuguejs/delegation-client/msal";
import { appendStep, outcomeOf } from "./token-path.js";

/** Where the token path is kept: read the path so far, write the longer one. */
export type TokenPathStore = { readonly read: () => string | null; readonly write: (path: string) => void };

/** The MSAL step each call is, as the token path names it. */
export const STEP_OF = {
  acquireTokenSilent: "cache",
  ssoSilent: "sso-iframe",
  acquireTokenPopup: "popup",
  acquireTokenRedirect: "redirect",
} as const;

export const traced = (msal: MsalClient, store: TokenPathStore): MsalClient => {
  const note = async <T>(step: string, attempt: () => Promise<T>): Promise<T> => {
    const ended = (outcome: string): void => store.write(appendStep(store.read(), step, outcome));
    try {
      const result = await attempt();
      ended("ok");
      return result;
    } catch (e) {
      ended(outcomeOf(e));
      throw e;
    }
  };
  return {
    getAllAccounts: (filter) => msal.getAllAccounts(filter),
    acquireTokenSilent: (request) => note(STEP_OF.acquireTokenSilent, () => msal.acquireTokenSilent(request)),
    ssoSilent: (request) => note(STEP_OF.ssoSilent, () => msal.ssoSilent(request)),
    acquireTokenPopup: (request) => note(STEP_OF.acquireTokenPopup, () => msal.acquireTokenPopup(request)),
    acquireTokenRedirect: (request) => note(STEP_OF.acquireTokenRedirect, () => msal.acquireTokenRedirect(request)),
  };
};
