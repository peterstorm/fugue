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
 *   3. A run the redirect fallback interrupted is finished with no click.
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
import { parseFrontendConfig, type FrontendConfig } from "./config.js";
import { decodePending, encodePending, PENDING_KEY, type PendingAction } from "./pending.js";

type PageState = "loading" | "signing-in" | "ready" | "running" | "redirecting" | "done" | "failed";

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

/** The steps MSAL took this tab session, kept across the redirect fallback's page reload. */
const TOKEN_PATH_KEY = "fugue.token-path";

/** MSAL, noting each step it is asked to take and how that ended (a result, or the error code). */
const traced = (msal: PublicClientApplication): MsalClient => {
  const note = async <T>(step: string, attempt: Promise<T>): Promise<T> => {
    const ended = (outcome: string): void => {
      const path = [sessionStorage.getItem(TOKEN_PATH_KEY), `${step}:${outcome}`].filter((t) => t !== null && t !== "").join(" ");
      sessionStorage.setItem(TOKEN_PATH_KEY, path);
      element("token-path").textContent = path;
    };
    try {
      const result = await attempt;
      ended("ok");
      return result;
    } catch (e) {
      ended(typeof e === "object" && e !== null && "errorCode" in e ? String(e.errorCode) : "error");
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

/** The form's input as JSON, or why not. */
const inputOf = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly why: string } => {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
};

const perform = async (client: FugueDelegationClient, action: PendingAction): Promise<void> => {
  const input = action.kind === "start" ? inputOf(action.input) : { ok: true as const, value: undefined };
  if (!input.ok) return show("failed", { kind: "input-not-json", why: input.why });
  sessionStorage.setItem(PENDING_KEY, encodePending(action));
  show("running");
  const answer = action.kind === "start" ? await client.startRun(action.dagId, input.value) : await client.reauthorize(action.runId);
  if (!answer.ok && answer.error.kind === "user-token" && answer.error.fault.kind === "redirecting") {
    show("redirecting"); // the page is leaving for Entra; the action finishes on return
    return;
  }
  sessionStorage.removeItem(PENDING_KEY);
  if (answer.ok) show("done", answer.value);
  else show("failed", answer.error);
};

const main = async (): Promise<void> => {
  show("loading");
  const config = parseFrontendConfig(await (await fetch("/config.json")).json());
  if (!config.ok) return show("failed", config.error);
  const keycloak = await signIn(config.value);
  if (keycloak === undefined) return;
  const msal = await msalFor(config.value);

  const realmToken = async (): Promise<string> => {
    await keycloak.updateToken(30);
    if (keycloak.token === undefined) throw new Error("signed out");
    return keycloak.token;
  };
  const client = createFugueDelegationClient({
    host: new URL(window.location.origin),
    realmToken,
    userTokens: msalUserTokens(traced(msal), { fallback: config.value.fallback }),
  });

  const identity = realmIdentityOf(await realmToken());
  element("who").textContent = identity.ok ? `Entra ${identity.value.oid} in ${identity.value.tid}` : `realm token names no Entra identity (${identity.error.why})`;
  element("token-path").textContent = sessionStorage.getItem(TOKEN_PATH_KEY) ?? "";
  element<HTMLInputElement>("dag").value = config.value.dagId;
  element<HTMLTextAreaElement>("input").value = config.value.input;
  const run = (action: PendingAction): void => {
    perform(client, action).catch((e: unknown) => show("failed", { kind: "page-error", why: e instanceof Error ? e.message : String(e) }));
  };
  element("start").addEventListener("click", () => {
    run({ kind: "start", dagId: element<HTMLInputElement>("dag").value, input: element<HTMLTextAreaElement>("input").value });
  });
  element("reauthorize").addEventListener("click", () => {
    run({ kind: "reauthorize", runId: element<HTMLInputElement>("run").value });
  });
  element("sign-out").addEventListener("click", () => {
    sessionStorage.clear();
    void keycloak.logout({ redirectUri: window.location.origin });
  });

  const pending = decodePending(sessionStorage.getItem(PENDING_KEY));
  if (pending !== undefined) return perform(client, pending);
  show("ready");
};

main().catch((e: unknown) => show("failed", { kind: "page-error", why: e instanceof Error ? e.message : String(e) }));
