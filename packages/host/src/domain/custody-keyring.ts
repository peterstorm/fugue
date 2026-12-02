/**
 * The custody keyring (DELEGATED_CUSTODY_KEYS): the grammar of the key material
 * the custody cipher (`adapters/custody-cipher.ts`) seals and opens under, and
 * the only CustodyKeyring builder. Pure.
 *
 * `loadConfig` reads the env value's JSON shape and hands it here, as it hands
 * an Entra id to `entra-guid.ts`. A diagnostic names kids, never key material.
 *
 * The brand's invariant (every key 32 bytes, the active kid one of them) holds
 * for the keyring's whole life, not only at the parse: the keyring is frozen
 * and its keys are a read-only view that owns its bytes and hands out copies,
 * so no holder can add, replace or drop a kid or overwrite a key. That is what
 * keeps the custody cipher's active-key lookup from ever missing.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { CustodyKeyring } from "./run-authority-contract.js";

/** An AES-256 key: exactly 32 bytes. */
const CUSTODY_KEY_BYTES = 32;

/** The keyring as DELEGATED_CUSTODY_KEYS spells it: the active kid and every kid's base64 key. */
export type CustodyKeyringShape = { readonly active: string; readonly keys: Readonly<Record<string, string>> };

/** Canonical base64 of exactly 32 bytes, decoded; anything else (wrong length, not base64, non-canonical) is undefined. */
const decodeCustodyKey = (encoded: string): Uint8Array | undefined => {
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length === CUSTODY_KEY_BYTES && bytes.toString("base64") === encoded ? new Uint8Array(bytes) : undefined;
};

/**
 * The keyring's keys, read-only. A typed array cannot be frozen, so the view
 * owns its bytes and every read answers a copy; it has no write method, and
 * the instance is frozen. (`Object.freeze` on a Map leaves its entries writable.)
 */
class CustodyKeys implements ReadonlyMap<string, Uint8Array> {
  readonly #keys: ReadonlyMap<string, Uint8Array>;

  constructor(keys: ReadonlyMap<string, Uint8Array>) {
    this.#keys = keys;
    Object.freeze(this);
  }

  get size(): number {
    return this.#keys.size;
  }

  has(kid: string): boolean {
    return this.#keys.has(kid);
  }

  get(kid: string): Uint8Array | undefined {
    const key = this.#keys.get(kid);
    return key === undefined ? undefined : new Uint8Array(key);
  }

  forEach(callback: (key: Uint8Array, kid: string, map: ReadonlyMap<string, Uint8Array>) => void): void {
    for (const [kid, key] of this.#copies()) callback(key, kid, this);
  }

  entries(): MapIterator<[string, Uint8Array]> {
    return this.#copies().entries();
  }

  keys(): MapIterator<string> {
    return this.#copies().keys();
  }

  values(): MapIterator<Uint8Array> {
    return this.#copies().values();
  }

  [Symbol.iterator](): MapIterator<[string, Uint8Array]> {
    return this.entries();
  }

  #copies(): Map<string, Uint8Array> {
    return new Map([...this.#keys].map(([kid, key]) => [kid, new Uint8Array(key)]));
  }
}

/** The only CustodyKeyring builder: every key 32 bytes and `active` one of them. Names kids, never key material. */
export const parseCustodyKeyring = (shape: CustodyKeyringShape): Result<CustodyKeyring, string> => {
  const keys = new Map<string, Uint8Array>();
  const bad: string[] = [];
  for (const [kid, encoded] of Object.entries(shape.keys)) {
    const key = decodeCustodyKey(encoded);
    if (key === undefined) bad.push(kid);
    else keys.set(kid, key);
  }
  if (keys.size === 0 && bad.length === 0) return err("DELEGATED_CUSTODY_KEYS must hold at least one key");
  if (bad.length > 0) return err(`DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: ${bad.join(", ")})`);
  if (!keys.has(shape.active)) return err(`DELEGATED_CUSTODY_KEYS active kid '${shape.active}' is not one of its keys`);
  const keyring: { readonly active: string; readonly keys: ReadonlyMap<string, Uint8Array> } = Object.freeze({
    active: shape.active,
    keys: new CustodyKeys(keys),
  });
  return ok(keyring as CustodyKeyring);
};
