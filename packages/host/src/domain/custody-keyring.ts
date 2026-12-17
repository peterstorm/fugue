/**
 * The custody keyring (DELEGATED_CUSTODY_KEYS): the grammar of the key material
 * the custody cipher (`adapters/custody-cipher.ts`) seals and opens under, and
 * the only CustodyKeyring builder and the only CustodyKid mint. Pure.
 *
 * `parseHostConfig` reads the env value's JSON shape and hands it here, as it hands
 * an Entra id to `entra-guid.ts`. A diagnostic names kids, never key material.
 *
 * The active kid travels with its key (`active: { kid, key }`, #73), so a
 * keyring without an active key is not representable and the custody cipher
 * seals under `active.key` with no lookup that could miss. Every other kid is
 * `retired`, never the active one, so the active key is held once; keyOf is
 * the one lookup across both, so a record sealed now opens later.
 *
 * The brand's invariant (every key 32 bytes, the active key held once) holds
 * for the keyring's whole life, not only at the parse: the keyring and its
 * active pair are frozen, the active key is read as a fresh copy through a
 * non-enumerable accessor (so no copy of the keyring carries it), and the
 * retired keys are a copying view (frozen-collections.ts's copyingMapOf: a
 * typed array cannot be frozen, so the view owns its bytes and hands out
 * copies), so no holder can add, replace or drop a kid or overwrite a key.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { copyingMapOf } from "./frozen-collections.js";
import { copyKeyBytes, decodeCanonicalBase64Key } from "./base64-key.js";
import type { CustodyKeyring, CustodyKid } from "./run-authority-contract.js";
import type { Unbranded } from "./run-authority.js";

/** An AES-256 key: exactly 32 bytes. */
const CUSTODY_KEY_BYTES = 32;

/** The keyring as DELEGATED_CUSTODY_KEYS spells it: the active kid and every kid's base64 key. */
export type CustodyKeyringShape = { readonly active: string; readonly keys: Readonly<Record<string, string>> };

/**
 * The only CustodyKeyring builder: every key 32 bytes and `active` one of them,
 * carried with its key; every other kid retired. Names kids, never key material.
 */
export const parseCustodyKeyring = (shape: CustodyKeyringShape): Result<CustodyKeyring, string> => {
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  const bad: string[] = [];
  for (const [kid, encoded] of Object.entries(shape.keys)) {
    const key = decodeCanonicalBase64Key(encoded, CUSTODY_KEY_BYTES);
    if (key === undefined) bad.push(kid);
    else keys.set(kid, key);
  }
  if (keys.size === 0 && bad.length === 0) return err("DELEGATED_CUSTODY_KEYS must hold at least one key");
  if (bad.length > 0) return err(`DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: ${bad.join(", ")})`);
  const activeKey = keys.get(shape.active);
  if (activeKey === undefined) return err(`DELEGATED_CUSTODY_KEYS active kid '${shape.active}' is not one of its keys`);
  // The one mint of CustodyKid: each kid here is one the keyring holds.
  const retired = new Map([...keys].filter(([kid]) => kid !== shape.active).map(([kid, key]) => [kid as CustodyKid, key] as const));
  const keyring: Unbranded<CustodyKeyring> = Object.freeze({
    active: activePairOf(shape.active as CustodyKid, activeKey),
    retired: copyingMapOf(retired, copyKeyBytes),
  });
  return ok(keyring as CustodyKeyring);
};

/**
 * The active kid with its key, frozen. The key is a non-enumerable accessor
 * answering a fresh copy, defined before the freeze, so JSON, a spread,
 * Object.assign or structuredClone of the pair (or of the keyring) carries the
 * kid alone, never key bytes.
 */
const activePairOf = (kid: CustodyKid, key: Uint8Array<ArrayBuffer>): CustodyKeyring["active"] =>
  Object.freeze(
    Object.defineProperty({ kid }, "key", { get: (): Uint8Array<ArrayBuffer> => copyKeyBytes(key), enumerable: false }),
  ) as CustodyKeyring["active"];

/**
 * The one lookup of a kid's key: the active key for the active kid, else that
 * retired kid's; a fresh copy either way. The kid may be any string (a stored
 * record's, untrusted): one the keyring does not hold answers undefined.
 */
export const keyOf = (keyring: CustodyKeyring, kid: string): Uint8Array<ArrayBuffer> | undefined => {
  // Widened, not cast: a read by any string is sound, since a kid the keyring does not hold finds nothing.
  const retired: ReadonlyMap<string, Uint8Array<ArrayBuffer>> = keyring.retired;
  return kid === keyring.active.kid ? keyring.active.key : retired.get(kid);
};
