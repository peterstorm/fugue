/** The page's calls to the realm and the host (ADR-0124). The tokens live here, in memory, and nowhere else. */

import type { HostAnswer } from "./answers.js";
import { realmSessionOf, tokenRequestOf } from "./sign-in.js";
import type { RealmClient, RealmGrant, RealmSession } from "./sign-in.js";

export interface ConnectionPorts {
  readonly client: RealmClient;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
}

export interface Connection {
  /** Trades a grant for a session; false when the realm gave none. */
  readonly signIn: (grant: RealmGrant) => Promise<boolean>;
  /** Asks the host as the signed-in reviewer; without a session the answer is the host's own 401. */
  readonly ask: (url: string, init: RequestInit) => Promise<HostAnswer>;
}

const SIGNED_OUT: HostAnswer = { kind: "answered", status: 401, body: undefined };

const parsedOr = (text: string): unknown => {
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
  const send = async (url: string, init: RequestInit): Promise<HostAnswer> => {
    try {
      const response = await fetch(url, { ...init, credentials: "omit", redirect: "error", cache: "no-store" });
      return { kind: "answered", status: response.status, body: parsedOr(await response.text()) };
    } catch {
      return { kind: "unreachable" };
    }
  };

  const signIn = async (grant: RealmGrant): Promise<boolean> => {
    const { url, form } = tokenRequestOf(client, grant);
    const answer = await send(url, { method: "POST", body: form });
    session = answer.kind === "answered" && answer.status === 200 ? realmSessionOf(answer.body, now()) : undefined;
    return session !== undefined;
  };

  const ask = async (url: string, init: RequestInit): Promise<HostAnswer> => {
    // Reading takes longer than an access token lives, so a spent one is renewed first.
    if (session?.refreshToken !== undefined && session.renewAtMs <= now()) {
      await signIn({ kind: "refresh", refreshToken: session.refreshToken });
    }
    return session === undefined ? SIGNED_OUT : send(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${session.accessToken}` } });
  };

  return { signIn, ask };
};
