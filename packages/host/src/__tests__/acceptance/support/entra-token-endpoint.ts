/**
 * The fake Entra token endpoint: answers each grant and records what every
 * credential was issued for.
 *
 * Every opaque token it issues is one of the ledger's sentinels
 * (credential-sentinel.ts), which the FR-022 scan always looks for. A fake that
 * issued any other opaque token would go unscanned.
 */

import { decodeJwt } from "jose";
import { match } from "ts-pattern";
import type { HttpPostResponse } from "../../../adapters/fetch-http-post.js";
import type { CredentialLedger } from "./credential-sentinel.js";

/**
 * What the fake Entra endpoint issued a credential for: one variant per grant
 * and credential kind, each carrying only what that issue names. Client
 * credentials name the client and either the agent identity (fmi_path, T1) or
 * the scope (an app access token); on-behalf-of names the user assertion and
 * its oid; a refresh redeem names the oid of the refresh credential it redeemed.
 */
export type IssuedToken =
  | { readonly grant: "client_credentials"; readonly kind: "t1-token"; readonly value: string; readonly client: string; readonly fmiPath: string }
  | {
      readonly grant: "client_credentials";
      readonly kind: "entra-app-access-token";
      readonly value: string;
      readonly client: string;
      readonly scope: string | undefined;
    }
  | {
      readonly grant: "on-behalf-of";
      readonly kind: "obo-access-token";
      readonly value: string;
      readonly client: string;
      readonly scope: string | undefined;
      readonly oid: string | undefined;
      /** The user assertion the credential was issued for. */
      readonly assertion: string;
    }
  | {
      readonly grant: "on-behalf-of";
      readonly kind: "refresh-token";
      readonly value: string;
      readonly client: string;
      readonly oid: string | undefined;
      /** The user assertion the credential was issued for. */
      readonly assertion: string;
    }
  | {
      readonly grant: "refresh";
      readonly kind: "obo-access-token";
      readonly value: string;
      readonly client: string;
      readonly scope: string | undefined;
      readonly oid: string | undefined;
    }
  | { readonly grant: "refresh"; readonly kind: "redeem-refresh-token"; readonly value: string; readonly client: string; readonly oid: string | undefined };

/** The credential kinds the Entra endpoint issues. */
export type IssuedKind = IssuedToken["kind"];

declare const issuedTokensBrand: unique symbol;

/**
 * Every credential the Entra endpoint issued, by value: read-only to every
 * consumer. Minted only by createIssuedTokens, which keeps the store's writer
 * in this module for entraTokenAnswer, so the endpoint is its only writer.
 */
export type IssuedTokens = ReadonlyMap<string, IssuedToken> & { readonly [issuedTokensBrand]: "IssuedTokens" };

type RecordIssue = (token: IssuedToken) => void;

/** Each store's one writer, reachable only through writerOf, which only entraTokenAnswer calls. */
const issuedTokenWriters = new WeakMap<IssuedTokens, RecordIssue>();

export const createIssuedTokens = (): IssuedTokens => {
  const tokens = new Map<string, IssuedToken>();
  const readOnly: ReadonlyMap<string, IssuedToken> = tokens;
  // The brand's one mint site: the store is the map this module alone writes.
  const store = readOnly as IssuedTokens;
  issuedTokenWriters.set(store, (token) => {
    tokens.set(token.value, token);
  });
  return store;
};

const writerOf = (issued: IssuedTokens): RecordIssue => {
  const write = issuedTokenWriters.get(issued);
  // Unreachable: the brand is minted only by createIssuedTokens, which registers the writer.
  if (write === undefined) throw new Error("an IssuedTokens store createIssuedTokens did not mint");
  return write;
};

/** The credentials of `kind` the Entra endpoint issued to a world, in issue order, narrowed to that kind's variants. */
export const issuedOfKind = <K extends IssuedKind>(
  world: { readonly issued: ReadonlyMap<string, IssuedToken> },
  kind: K,
): readonly Extract<IssuedToken, { readonly kind: K }>[] =>
  [...world.issued.values()].filter((t): t is Extract<IssuedToken, { readonly kind: K }> => t.kind === kind);

/** The values the Entra endpoint issues: `tagged` (`<sentinel>.<serial>`, one per issue) or `bare` (the kind's sentinel itself). */
export type EntraCredentialValues = "tagged" | "bare";

/** A string claim of decoded JWT claims, or undefined when absent or not a string. */
export const stringClaim = (claims: Readonly<Record<string, unknown>>, name: string): string | undefined => {
  const value = claims[name];
  return typeof value === "string" ? value : undefined;
};

/** The `expires_in` every credential the Entra token endpoint issues carries. */
export const ENTRA_EXPIRES_IN_SEC = 3600;

/** Entra's answer to a refresh credential it never issued (AADSTS70000): settled, nothing issued. */
const INVALID_REFRESH_TOKEN: HttpPostResponse = {
  status: 400,
  json: {
    error: "invalid_grant",
    error_description: "AADSTS70000: The provided value for the 'refresh_token' is not valid.",
    error_codes: [70000],
  },
};

/** An Entra token request, classified by its grant: the one grant dispatch the endpoint answers by. */
export type EntraGrantRequest =
  /** Client credentials naming an agent identity in fmi_path: the agent-id blueprint step, yielding T1. */
  | { readonly grant: "t1"; readonly client: string; readonly fmiPath: string }
  /** Client credentials without fmi_path: an app access token for the client and scope. */
  | { readonly grant: "app"; readonly client: string; readonly scope: string | undefined }
  | { readonly grant: "on-behalf-of"; readonly client: string; readonly scope: string | undefined; readonly assertion: string }
  | { readonly grant: "refresh"; readonly client: string; readonly scope: string | undefined; readonly refreshToken: string };

/** The grant a form asks for, or undefined for a request the endpoint answers `invalid_request`. */
export const classifyEntraGrant = (form: CapturedFormPost["form"]): EntraGrantRequest | undefined => {
  const client = form.client_id ?? "";
  if (form.grant_type === "client_credentials") {
    return form.fmi_path !== undefined ? { grant: "t1", client, fmiPath: form.fmi_path } : { grant: "app", client, scope: form.scope };
  }
  if (form.grant_type === ON_BEHALF_OF_GRANT && form.requested_token_use === "on_behalf_of") {
    return { grant: "on-behalf-of", client, scope: form.scope, assertion: form.assertion ?? "" };
  }
  if (form.grant_type === "refresh_token") return { grant: "refresh", client, scope: form.scope, refreshToken: form.refresh_token ?? "" };
  return undefined;
};

type RefreshCredential = Extract<IssuedToken, { readonly kind: "refresh-token" | "redeem-refresh-token" }>;

const isRefreshCredential = (token: IssuedToken | undefined): token is RefreshCredential =>
  token?.kind === "refresh-token" || token?.kind === "redeem-refresh-token";

type Unissued = IssuedToken extends infer T ? (T extends IssuedToken ? Omit<T, "value"> : never) : never;

/**
 * The Entra token endpoint: each credential recorded in the ledger and the
 * issued store under what it was issued for. T1 for a blueprint step, an app
 * access token for client credentials, an access and a refresh credential for
 * the assertion's user on an on-behalf-of exchange, and an access credential
 * plus a new refresh credential (which custody must drop unread, D1) for the
 * refresh credential's user on a redeem. A refresh presenting anything but a
 * refresh credential this endpoint issued is refused `invalid_grant`
 * (AADSTS70000) and issues nothing, so a host presenting the wrong credential
 * cannot pass. `values` picks only what each issue's value is.
 */
export const entraTokenAnswer = (ledger: CredentialLedger, issued: IssuedTokens, values: EntraCredentialValues = "tagged") => {
  let serial = 0;
  const recordIssue = writerOf(issued);
  const issue = (token: Unissued): string => {
    const value = values === "tagged" ? `${ledger.sentinels[token.kind]}.${++serial}` : ledger.sentinels[token.kind];
    ledger.record(token.kind, value);
    recordIssue({ ...token, value });
    return value;
  };
  const answer = (json: Readonly<Record<string, unknown>>): HttpPostResponse => ({
    status: 200,
    json: { token_type: "Bearer", expires_in: ENTRA_EXPIRES_IN_SEC, ...json },
  });
  return (request: CapturedFormPost): HttpPostResponse => {
    const classified = classifyEntraGrant(request.form);
    if (classified === undefined) return { status: 400, json: { error: "invalid_request" } };
    return match(classified)
      .with({ grant: "t1" }, ({ client, fmiPath }) =>
        answer({ access_token: issue({ grant: "client_credentials", kind: "t1-token", client, fmiPath }) }),
      )
      .with({ grant: "app" }, ({ client, scope }) =>
        answer({ access_token: issue({ grant: "client_credentials", kind: "entra-app-access-token", client, scope }) }),
      )
      .with({ grant: "on-behalf-of" }, ({ client, scope, assertion }) => {
        const oid = stringClaim(decodeJwt(assertion), "oid");
        return answer({
          access_token: issue({ grant: "on-behalf-of", kind: "obo-access-token", client, scope, oid, assertion }),
          refresh_token: issue({ grant: "on-behalf-of", kind: "refresh-token", client, oid, assertion }),
        });
      })
      .with({ grant: "refresh" }, ({ client, scope, refreshToken }) => {
        const presented = issued.get(refreshToken);
        if (!isRefreshCredential(presented)) return INVALID_REFRESH_TOKEN;
        const { oid } = presented;
        return answer({
          access_token: issue({ grant: "refresh", kind: "obo-access-token", client, scope, oid }),
          refresh_token: issue({ grant: "refresh", kind: "redeem-refresh-token", client, oid }),
        });
      })
      .exhaustive();
  };
};

/** One form POST a token endpoint received. */
export type CapturedFormPost = { readonly url: string; readonly form: Readonly<Record<string, string>> };

export const ON_BEHALF_OF_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
