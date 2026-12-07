/**
 * The Entra identity a realm token names: its `entra_oid` and `entra_tid`
 * claims, which the host requires a delegated user token's `oid` and `tid` to
 * equal. Read here only to pick the matching Entra account; the payload is
 * decoded, never verified, since the host verifies the token. Pure; never
 * throws.
 */

import { z } from "zod";
import { ObjectIdWire, TenantIdWire, type EntraObjectId, type EntraTenantId } from "./entra.js";
import { err, ok, type Result } from "./result.js";

export type RealmIdentity = { readonly oid: EntraObjectId; readonly tid: EntraTenantId };

/** Why a realm token names no Entra identity; never carries the token or a claim value. */
export type RealmTokenFault = { readonly kind: "realm-token-unreadable"; readonly why: "not-a-jwt" | "payload-not-json" | "no-entra-identity" };

const IdentityClaimsWire = z.object({ entra_oid: ObjectIdWire, entra_tid: TenantIdWire });

/** base64url to text, `undefined` when it is not base64url. */
const base64UrlText = (segment: string): string | undefined => {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return undefined;
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(segment.length / 4) * 4, "=");
  try {
    const binary = atob(base64);
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return undefined; // not base64, or not UTF-8: no payload to read
  }
};

const jsonOf = (text: string): Result<unknown, "payload-not-json"> => {
  try {
    const parsed: unknown = JSON.parse(text);
    return ok(parsed);
  } catch {
    return err("payload-not-json");
  }
};

/** The Entra identity a realm token's payload names. */
export const realmIdentityOf = (realmToken: string): Result<RealmIdentity, RealmTokenFault> => {
  const segments = realmToken.split(".");
  const payload = segments.length === 3 && segments[1] !== undefined ? base64UrlText(segments[1]) : undefined;
  if (payload === undefined) return err({ kind: "realm-token-unreadable", why: "not-a-jwt" });
  const json = jsonOf(payload);
  if (!json.ok) return err({ kind: "realm-token-unreadable", why: json.error });
  const claims = IdentityClaimsWire.safeParse(json.value);
  return claims.success ? ok({ oid: claims.data.entra_oid, tid: claims.data.entra_tid }) : err({ kind: "realm-token-unreadable", why: "no-entra-identity" });
};

/** The part of an Entra account (MSAL's `AccountInfo`) the match reads: its object id and tenant. */
export type EntraAccount = { readonly localAccountId: string; readonly tenantId: string };

/**
 * The account among `accounts` that is the realm user in Entra, the first
 * when several are: the one whose object id and tenant equal the realm
 * token's, compared case blind. A token from any other account is refused by
 * the host, so none is ever used.
 */
export const accountFor = <A extends EntraAccount>(accounts: readonly A[], identity: RealmIdentity): A | undefined =>
  accounts.find((account) => account.localAccountId.toLowerCase() === identity.oid && account.tenantId.toLowerCase() === identity.tid);
