/**
 * The token-store keyring (FUGUE_TOKEN_STORE_KEYS, ADR-0113): the keys the
 * team-token store digests tokens under, in the custody keyring's grammar. The
 * active kid's key digests every write; every other kid's is still read, so a
 * rotation adds a kid, switches `active`, and drops the old kid once no record
 * needs it (the boot census says when).
 *
 * A kid is part of every Redis key written under it, so it never holds `:`. A
 * diagnostic names kids, never key material. The keyring is frozen and its keys
 * are a copying view, so the brand's invariant holds for its whole life.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { copyKeyBytes, decodeCanonicalBase64Key } from "./base64-key.js";
import { copyingMapOf } from "./frozen-collections.js";

/** An HMAC-SHA256 key: 32 bytes, the hash's own block-sized strength. */
const TOKEN_STORE_KEY_BYTES = 32;

/** A kid as it appears in a Redis key: no `:`, so a key splits back into its parts. */
const KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

declare const __kidBrand: unique symbol;

export type TokenStoreKid = string & { readonly [__kidBrand]: "TokenStoreKid" };

/** Names the kid: a kid is not secret. */
export const parseTokenStoreKid = (raw: string): Result<TokenStoreKid, string> =>
  KID_PATTERN.test(raw) ? ok(raw as TokenStoreKid) : err(`'${raw}' is not a token-store kid (1-32 of A-Z a-z 0-9 _ -)`);

declare const __keyringBrand: unique symbol;

/**
 * `master`: the supervisor's keys, from which each tenant's key is derived.
 * `tenant`: keys already derived for one tenant, which a worker is given in
 * place of the master keys (#229); digested under as they are.
 */
export const TOKEN_STORE_KEYRING_SCOPES = ["master", "tenant"] as const;

export type TokenStoreKeyringScope = (typeof TOKEN_STORE_KEYRING_SCOPES)[number];

/** `activeKey` is carried beside the active kid so no reader looks it up in `keys`. */
export type TokenStoreKeyring = {
  readonly active: TokenStoreKid;
  readonly scope: TokenStoreKeyringScope;
  readonly activeKey: Uint8Array;
  readonly keys: ReadonlyMap<TokenStoreKid, Uint8Array>;
} & { readonly [__keyringBrand]: "TokenStoreKeyring" };

/** An absent scope is `master`, as every keyring written before scopes was. */
export type TokenStoreKeyringShape = {
  readonly active: string;
  readonly scope?: TokenStoreKeyringScope | undefined;
  readonly keys: Readonly<Record<string, string>>;
};

export const parseTokenStoreKeyring = (shape: TokenStoreKeyringShape): Result<TokenStoreKeyring, string> => {
  const keys = new Map<TokenStoreKid, Uint8Array>();
  const badKids: string[] = [];
  const badKeys: string[] = [];
  for (const [rawKid, encoded] of Object.entries(shape.keys)) {
    const kid = parseTokenStoreKid(rawKid);
    const key = decodeCanonicalBase64Key(encoded, TOKEN_STORE_KEY_BYTES);
    if (!kid.ok) badKids.push(rawKid);
    else if (key === undefined) badKeys.push(rawKid);
    else keys.set(kid.value, key);
  }
  if (badKids.length > 0) {
    return err(`FUGUE_TOKEN_STORE_KEYS kids must each be 1-32 of A-Z a-z 0-9 _ - (not: ${badKids.join(", ")})`);
  }
  if (badKeys.length > 0) {
    return err(`FUGUE_TOKEN_STORE_KEYS keys must each be base64 of exactly 32 bytes (not: ${badKeys.join(", ")})`);
  }
  if (keys.size === 0) return err("FUGUE_TOKEN_STORE_KEYS must hold at least one key");
  const active = [...keys].find(([kid]) => kid === shape.active);
  if (active === undefined) return err(`FUGUE_TOKEN_STORE_KEYS active kid '${shape.active}' is not one of its keys`);
  const [activeKid, activeKey] = active;
  const view = copyingMapOf(keys, copyKeyBytes);
  const keyring: Omit<TokenStoreKeyring, typeof __keyringBrand> = Object.freeze({
    active: activeKid,
    scope: shape.scope ?? "master",
    get activeKey(): Uint8Array {
      return copyKeyBytes(activeKey);
    },
    keys: view,
  });
  return ok(keyring as TokenStoreKeyring);
};
