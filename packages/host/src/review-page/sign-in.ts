/**
 * The review page's sign-in (ADR-0124), pure: the authorization code flow with
 * PKCE (RFC 7636) as a public client of the realm, so neither the page nor the
 * host holds a client secret.
 */

import { isJsonObject } from "../hitl/json-object.js";
import type { HttpAnswer } from "./answers.js";

export interface RealmClient {
  readonly issuer: string;
  readonly clientId: string;
}

/** What must survive the trip to the realm and back; kept in the tab, used once. */
export interface SignInAttempt {
  readonly state: string;
  readonly verifier: string;
  readonly runId: string;
}

const realmEndpoint = ({ issuer }: RealmClient, name: "auth" | "token"): string =>
  `${issuer.replace(/\/+$/, "")}/protocol/openid-connect/${name}`;

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export const newSignInAttempt = (runId: string, randomBytes: (length: number) => Uint8Array): SignInAttempt => ({
  state: base64url(randomBytes(32)),
  verifier: base64url(randomBytes(32)),
  runId,
});

export const parseSignInAttempt = (stored: string | null): SignInAttempt | undefined => {
  if (stored === null) return undefined;
  try {
    const raw: unknown = JSON.parse(stored);
    return isJsonObject(raw) && typeof raw.state === "string" && typeof raw.verifier === "string" && typeof raw.runId === "string"
      ? { state: raw.state, verifier: raw.verifier, runId: raw.runId }
      : undefined;
  } catch {
    return undefined;
  }
};

/** `switch-account` makes the realm ask who is signing in, although it has a session. */
export type SignInPrompt = "realm-session" | "switch-account";

/** The answer comes back in the fragment, which browsers never send, so no code reaches an access log. */
export const authorizationUrl = async (
  client: RealmClient,
  { state, verifier }: SignInAttempt,
  redirectUri: string,
  prompt: SignInPrompt,
): Promise<string> => {
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    response_type: "code",
    response_mode: "fragment",
    client_id: client.clientId,
    redirect_uri: redirectUri,
    scope: "openid",
    state,
    code_challenge: base64url(new Uint8Array(challenge)),
    code_challenge_method: "S256",
    ...(prompt === "switch-account" ? { prompt: "login" } : {}),
  });
  return `${realmEndpoint(client, "auth")}?${query}`;
};

export type RealmCallback =
  | { readonly kind: "none" }
  | { readonly kind: "code"; readonly state: string; readonly code: string }
  | { readonly kind: "refused"; readonly state: string; readonly error: string };

/** A fragment without `state` is not the realm's answer. */
export const realmCallbackOf = (fragment: string): RealmCallback => {
  const answer = new URLSearchParams(fragment.replace(/^#/, ""));
  const [state, code, error] = [answer.get("state"), answer.get("code"), answer.get("error")];
  if (state === null) return { kind: "none" };
  if (error !== null) return { kind: "refused", state, error };
  return code === null ? { kind: "none" } : { kind: "code", state, code };
};

/** The realm's tokens, held in memory only: closing or reloading the tab forgets them. */
export interface RealmSession {
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  /** Epoch ms from which the access token is renewed before use. */
  readonly renewAtMs: number;
}

export type RealmGrant =
  | { readonly kind: "code"; readonly code: string; readonly verifier: string; readonly redirectUri: string }
  | { readonly kind: "refresh"; readonly refreshToken: string };

export const tokenRequestOf = (client: RealmClient, grant: RealmGrant): { readonly url: string; readonly form: URLSearchParams } => ({
  url: realmEndpoint(client, "token"),
  form: new URLSearchParams({
    client_id: client.clientId,
    ...(grant.kind === "code"
      ? { grant_type: "authorization_code", code: grant.code, code_verifier: grant.verifier, redirect_uri: grant.redirectUri }
      : { grant_type: "refresh_token", refresh_token: grant.refreshToken }),
  }),
});

/** Renewed this long before it expires, so it does not expire on its way to the host. */
const RENEWAL_MARGIN_MS = 15_000;

/** `undefined` when the body holds no access token. Without a lifetime, the host decides when the token is spent. */
export const realmSessionOf = (body: unknown, nowMs: number): RealmSession | undefined => {
  if (!isJsonObject(body) || typeof body.access_token !== "string" || body.access_token === "") return undefined;
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    renewAtMs: typeof body.expires_in === "number" ? nowMs + body.expires_in * 1000 - RENEWAL_MARGIN_MS : Number.POSITIVE_INFINITY,
  };
};

/** `refused`: the realm will not honour this grant again. `failed`: it might, later. */
export type GrantAnswer =
  | { readonly kind: "signed-in"; readonly session: RealmSession }
  | { readonly kind: "refused"; readonly error: string }
  | { readonly kind: "failed"; readonly detail: string };

export const grantAnswerOf = (answer: HttpAnswer, nowMs: number): GrantAnswer => {
  // A browser does not tell a page whether the network failed or the realm does not list its origin.
  if (answer.kind === "unreachable") return { kind: "failed", detail: "The sign-in service did not answer, or does not allow this page." };
  const { status, body } = answer;
  // RFC 6749 section 5.2.
  if (status === 400 || status === 401) {
    return { kind: "refused", error: isJsonObject(body) && typeof body.error === "string" ? body.error : `HTTP ${status}` };
  }
  const session = status === 200 ? realmSessionOf(body, nowMs) : undefined;
  return session === undefined ? { kind: "failed", detail: `The sign-in service gave no usable answer (HTTP ${status}).` } : { kind: "signed-in", session };
};
