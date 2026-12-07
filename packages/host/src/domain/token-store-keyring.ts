/**
 * The token-store keyring (FUGUE_TOKEN_STORE_KEYS, ADR-0113): the keys the
 * team-token store digests tokens under, and the only TokenStoreKeyring
 * builder. Pure.
 *
 * `{ "active": "<kid>", "keys": { "<kid>": "<base64 of 32 bytes>" } }`, the
 * custody keyring's grammar. The active kid's key digests every record the
 * store writes; every other kid's key is still read, so a rotation adds a kid,
 * switches `active`, and drops the old kid once no record needs it (the boot
 * census says when).
 *
 * A kid is part of every Redis key written under it
 * (`fugue:<tenant>:tokens:hmac-sha256:<kid>:<hex>`), so its grammar is narrow:
 * 1 to 32 of `A-Z a-z 0-9 _ -`, never `:`. A diagnostic names kids, never key
 * material.
 *
 * The brand's invariant (every key 32 bytes, the active kid one of them, every
 * kid in its grammar) holds for the keyring's whole life: the keyring is frozen
 * and its keys are a copying view (frozen-collections.ts), as the custody
 * keyring's are.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { decodeCanonicalBase64Key } from "./base64-key.js";
import { copyingMapOf } from "./frozen-collections.js";

/** An HMAC-SHA256 key: 32 bytes, the hash's own block-sized strength. */
const TOKEN_STORE_KEY_BYTES = 32;

/** A kid as it appears in a Redis key: no `:`, so a key splits back into its parts. */
const KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

declare const __kidBrand: unique symbol;

/** A token-store key id, in KID_PATTERN's grammar; minted only by parseTokenStoreKid. */
export type TokenStoreKid = string & { readonly [__kidBrand]: "TokenStoreKid" };

/** `raw` as a kid, or why it is not one. Names the kid: a kid is not secret. */
export const parseTokenStoreKid = (raw: string): Result<TokenStoreKid, string> =>
  KID_PATTERN.test(raw) ? ok(raw as TokenStoreKid) : err(`'${raw}' is not a token-store kid (1-32 of A-Z a-z 0-9 _ -)`);

declare const __keyringBrand: unique symbol;

/**
 * FUGUE_TOKEN_STORE_KEYS parsed; built only by parseTokenStoreKeyring, which
 * freezes it. `activeKey` is the active kid's key, carried beside it so no
 * reader looks the active kid up in `keys`.
 */
export type TokenStoreKeyring = {
  readonly active: TokenStoreKid;
  readonly activeKey: Uint8Array;
  readonly keys: ReadonlyMap<TokenStoreKid, Uint8Array>;
} & { readonly [__keyringBrand]: "TokenStoreKeyring" };

/** The keyring as FUGUE_TOKEN_STORE_KEYS spells it: the active kid and every kid's base64 key. */
export type TokenStoreKeyringShape = { readonly active: string; readonly keys: Readonly<Record<string, string>> };

const copyKey = (key: Uint8Array): Uint8Array => new Uint8Array(key);

/** The only TokenStoreKeyring builder. Names kids, never key material. */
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
  const view = copyingMapOf(keys, copyKey);
  const keyring: Omit<TokenStoreKeyring, typeof __keyringBrand> = Object.freeze({
    active: activeKid,
    get activeKey(): Uint8Array {
      return copyKey(activeKey);
    },
    keys: view,
  });
  return ok(keyring as TokenStoreKeyring);
};
