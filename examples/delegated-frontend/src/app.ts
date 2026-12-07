/**
 * The browser shell: sign in through Keycloak (brokered to Entra), then
 * start or re-authorize delegated runs with @fuguejs/delegation-client,
 * MSAL supplying the user's Entra token per agent.
 *
 * Order on every load (src/load.ts, tested there):
 *   1. keycloak-js first: it reads and clears its own callback fragment. Not
 *      signed in, it sends the page to Keycloak with the Entra identity
 *      provider hint, so the employee signs in once, at Entra.
 *   2. The pending action is taken from storage, once, before anything else
 *      can fail, so it is never replayed.
 *   3. MSAL: initialize, then handleRedirectPromise, so a token the redirect
 *      fallback brought back is cached before any run asks.
 *   4. A run the redirect fallback interrupted is finished with no click.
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
import { msalUserTokens } from "@fuguejs/delegation-client/msal";
import Keycloak from "keycloak-js";
import { performAction, takePending, type PageView } from "./actions.js";
import { parseFrontendConfig, type FrontendConfig } from "./config.js";
import { loadPage } from "./load.js";
import { messageOf } from "./message.js";
import type { PendingAction } from "./pending.js";
import { TOKEN_PATH_KEY } from "./token-path.js";
import { traced } from "./traced.js";

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`the page has no #${id}`);
  return found as T;
};

const show = (view: PageView): void => {
  document.body.dataset["state"] = view.state;
  element("state").textContent = view.state;
  if (view.state === "done") element("result").textContent = JSON.stringify(view.value, null, 2);
  if (view.state === "failed") element("result").textContent = JSON.stringify(view.error, null, 2);
};

/** A throw the page did not expect, shown as the last answer. */
const pageError = (e: unknown): void => show({ state: "failed", error: { kind: "page-error", why: messageOf(e) } });

const signIn = async (config: FrontendConfig): Promise<Keycloak | undefined> => {
  const keycloak = new Keycloak({ url: config.keycloak.url, realm: config.keycloak.realm, clientId: config.keycloak.clientId });
  const authenticated = await keycloak.init({ pkceMethod: "S256", checkLoginIframe: false });
  if (authenticated) return keycloak;
  show({ state: "signing-in" });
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

/** The token path, kept in session storage across the redirect fallback's reload and shown in #token-path. */
const tokenPathStore = {
  read: () => sessionStorage.getItem(TOKEN_PATH_KEY),
  write: (path: string) => {
    sessionStorage.setItem(TOKEN_PATH_KEY, path);
    element("token-path").textContent = path;
  },
};

/** The signed-in page: MSAL, the client, and the controls; how it performs an action. */
const startPage = async (config: FrontendConfig, keycloak: Keycloak): Promise<(action: PendingAction) => Promise<void>> => {
  const msal = await msalFor(config);

  const realmToken = async (): Promise<string> => {
    await keycloak.updateToken(30);
    if (keycloak.token === undefined) throw new Error("signed out");
    return keycloak.token;
  };
  const client: FugueDelegationClient = createFugueDelegationClient({
    host: new URL(window.location.origin),
    realmToken,
    userTokens: msalUserTokens(traced(msal, tokenPathStore), { fallback: config.fallback }),
  });

  const identity = realmIdentityOf(await realmToken());
  element("who").textContent = identity.ok ? `Entra ${identity.value.oid} in ${identity.value.tid}` : `realm token names no Entra identity (${identity.error.why})`;
  element("token-path").textContent = sessionStorage.getItem(TOKEN_PATH_KEY) ?? "";
  element<HTMLInputElement>("dag").value = config.dagId;
  element<HTMLTextAreaElement>("input").value = config.input;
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
  return perform;
};

const main = async (): Promise<void> => {
  show({ state: "loading" });
  const config = parseFrontendConfig(await (await fetch("/config.json")).json());
  if (!config.ok) return show({ state: "failed", error: config.error });
  return loadPage({
    signIn: () => signIn(config.value),
    takePending: () => takePending(sessionStorage),
    start: (keycloak) => startPage(config.value, keycloak),
    ready: () => show({ state: "ready" }),
  });
};

main().catch(pageError);
