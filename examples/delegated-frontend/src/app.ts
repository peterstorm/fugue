/**
 * The browser shell: sign in through Keycloak (brokered to Entra), then
 * start or re-authorize delegated runs with @fuguejs/delegation-client,
 * MSAL supplying the user's Entra token per agent.
 *
 * Order on every load:
 *   1. keycloak-js first: it reads and clears its own callback fragment. Not
 *      signed in, it sends the page to Keycloak with the Entra identity
 *      provider hint, so the employee signs in once, at Entra.
 *   2. MSAL second: initialize, then handleRedirectPromise, so a token the
 *      redirect fallback brought back is cached before any run asks.
 *   3. A run the redirect fallback interrupted is finished with no click
 *      (src/actions.ts: taken from storage once, so it is never replayed).
 *
 * MSAL's redirect URI is /redirect.html, a page that only hands the answer
 * back (the redirect bridge), so a silent iframe never boots this app.
 *
 * The page states what it is doing in the body's state data attribute, the
 * last answer in #result, and how MSAL answered each token request in
 * #token-path (which step ran, and its result or error code), for the live
 * Playwright check and for a developer seeing which path their browser takes.
 */

import { PublicClientApplication } from "@azure/msal-browser";
import { createFugueDelegationClient, realmIdentityOf, type FugueDelegationClient } from "@fuguejs/delegation-client";
import { msalUserTokens, type MsalClient } from "@fuguejs/delegation-client/msal";
import Keycloak from "keycloak-js";
import { performAction, takePending, type PageState } from "./actions.js";
import { parseFrontendConfig, type FrontendConfig } from "./config.js";
import type { PendingAction } from "./pending.js";
import { appendStep, outcomeOf, TOKEN_PATH_KEY } from "./token-path.js";

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`the page has no #${id}`);
  return found as T;
};

const show = (state: PageState, result?: unknown): void => {
  document.body.dataset["state"] = state;
  element("state").textContent = state;
  if (result !== undefined) element("result").textContent = JSON.stringify(result, null, 2);
};

/** A throw the page did not expect, shown as the last answer. */
const pageError = (e: unknown): void => show("failed", { kind: "page-error", why: e instanceof Error ? e.message : String(e) });

const signIn = async (config: FrontendConfig): Promise<Keycloak | undefined> => {
  const keycloak = new Keycloak({ url: config.keycloak.url, realm: config.keycloak.realm, clientId: config.keycloak.clientId });
  const authenticated = await keycloak.init({ pkceMethod: "S256", checkLoginIframe: false });
  if (authenticated) return keycloak;
  show("signing-in");
  await keycloak.login(config.keycloak.idpHint === undefined ? {} : { idpHint: config.keycloak.idpHint });
  return undefined; // the page is leaving for Keycloak
};

const msalFor = async (config: FrontendConfig): Promise<PublicClientApplication> => {
  const msal = new PublicClientApplication({
    auth: {
      clientId: config.entra.clientId,
      authority: `https://login.microsoftonline.com/${config.entra.tenantId}`,
      redirectUri: new URL("/redirect.html", window.location.origin).toString(),
    },
    cache: { cacheLocation: "sessionStorage" },
  });
  await msal.initialize();
  await msal.handleRedirectPromise();
  return msal;
};

/** MSAL, noting each step it is asked to take and how that ended (a result, or the error code) in the token path. */
const traced = (msal: PublicClientApplication): MsalClient => {
  const note = async <T>(step: string, attempt: Promise<T>): Promise<T> => {
    const ended = (outcome: string): void => {
      const path = appendStep(sessionStorage.getItem(TOKEN_PATH_KEY), step, outcome);
      sessionStorage.setItem(TOKEN_PATH_KEY, path);
      element("token-path").textContent = path;
    };
    try {
      const result = await attempt;
      ended("ok");
      return result;
    } catch (e) {
      ended(outcomeOf(e));
      throw e;
    }
  };
  return {
    getAllAccounts: (filter) => msal.getAllAccounts(filter),
    acquireTokenSilent: (request) => note("cache", msal.acquireTokenSilent(request)),
    ssoSilent: (request) => note("sso-iframe", msal.ssoSilent(request)),
    acquireTokenPopup: (request) => note("popup", msal.acquireTokenPopup(request)),
    acquireTokenRedirect: (request) => note("redirect", msal.acquireTokenRedirect(request)),
  };
};

const main = async (): Promise<void> => {
  show("loading");
  const config = parseFrontendConfig(await (await fetch("/config.json")).json());
  if (!config.ok) return show("failed", config.error);
  const keycloak = await signIn(config.value);
  if (keycloak === undefined) return;
  // Taken before anything else can fail: a load that fails from here on does not replay the action on the next.
  const pending = takePending(sessionStorage);
  const msal = await msalFor(config.value);

  const realmToken = async (): Promise<string> => {
    await keycloak.updateToken(30);
    if (keycloak.token === undefined) throw new Error("signed out");
    return keycloak.token;
  };
  const client: FugueDelegationClient = createFugueDelegationClient({
    host: new URL(window.location.origin),
    realmToken,
    userTokens: msalUserTokens(traced(msal), { fallback: config.value.fallback }),
  });

  const identity = realmIdentityOf(await realmToken());
  element("who").textContent = identity.ok ? `Entra ${identity.value.oid} in ${identity.value.tid}` : `realm token names no Entra identity (${identity.error.why})`;
  element("token-path").textContent = sessionStorage.getItem(TOKEN_PATH_KEY) ?? "";
  element<HTMLInputElement>("dag").value = config.value.dagId;
  element<HTMLTextAreaElement>("input").value = config.value.input;
  const perform = (action: PendingAction): Promise<void> => performAction({ client, storage: sessionStorage, show }, action);
  const run = (action: PendingAction): void => {
    perform(action).catch(pageError);
  };
  element("start").addEventListener("click", () => {
    run({ kind: "start", dagId: element<HTMLInputElement>("dag").value, input: element<HTMLTextAreaElement>("input").value });
  });
  element("reauthorize").addEventListener("click", () => {
    run({ kind: "reauthorize", runId: element<HTMLInputElement>("run").value });
  });
  element("sign-out").addEventListener("click", () => {
    sessionStorage.clear();
    keycloak.logout({ redirectUri: window.location.origin }).catch(pageError);
  });

  if (pending !== undefined) return perform(pending);
  show("ready");
};

main().catch(pageError);
