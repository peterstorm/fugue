/** The page's calls to the realm and the host (ADR-0124). The tokens live here, in memory, and nowhere else. */

import type { HostAnswer, HttpAnswer } from "./answers.js";
import { grantAnswerOf, tokenRequestOf } from "./sign-in.js";
import type { GrantAnswer, RealmClient, RealmGrant, RealmSession } from "./sign-in.js";

export interface ConnectionPorts {
  readonly client: RealmClient;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
}

export interface Connection {
  /** Trades a grant for a session. A refusal ends the one there was; a failure keeps it. */
  readonly signIn: (grant: RealmGrant) => Promise<GrantAnswer>;
  /** Asks the host as the signed-in reviewer. Without a live session nothing is sent, and the answer says so. */
  readonly ask: (url: string, init: RequestInit) => Promise<HostAnswer>;
}

const jsonOrUndefined = (text: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
};

export const createConnection = ({ client, fetch, now }: ConnectionPorts): Connection => {
  let session: RealmSession | undefined;

  /** Never a cookie, never a redirect that would carry the token elsewhere. */
  const send = async (url: string, init: RequestInit): Promise<HttpAnswer> => {
    try {
      const response = await fetch(url, { ...init, credentials: "omit", redirect: "error", cache: "no-store" });
      return { kind: "answered", status: response.status, body: jsonOrUndefined(await response.text()) };
    } catch {
      return { kind: "unreachable" };
    }
  };

  const signIn = async (grant: RealmGrant): Promise<GrantAnswer> => {
    const { url, form } = tokenRequestOf(client, grant);
    const answer = grantAnswerOf(await send(url, { method: "POST", body: form }), now());
    if (answer.kind === "signed-in") session = answer.session;
    if (answer.kind === "refused") session = undefined;
    return answer;
  };

  const ask = async (url: string, init: RequestInit): Promise<HostAnswer> => {
    // Reading takes longer than an access token lives, so a spent one is renewed first.
    if (session?.refreshToken !== undefined && session.renewAtMs <= now()) {
      const renewal = await signIn({ kind: "refresh", refreshToken: session.refreshToken });
      if (renewal.kind === "failed") return { kind: "not-renewed", detail: renewal.detail };
    }
    return session === undefined
      ? { kind: "signed-out" }
      : send(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${session.accessToken}` } });
  };

  return { signIn, ask };
};
