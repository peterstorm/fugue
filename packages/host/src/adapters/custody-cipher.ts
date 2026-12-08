/**
 * The custody cipher (CT-3's CustodyCipher): AES-256-GCM over WebCrypto, keyed
 * by the deployment's CustodyKeyring (DELEGATED_CUSTODY_KEYS).
 *
 *   - seal encrypts under the keyring's active kid with a fresh 96-bit iv and
 *     the binding's canonical encoding (custodyAadOf) as additional
 *     authenticated data, and is the only SealedFor builder and the only place the refresh
 *     credential is revealed (FR-017, INV-3).
 *   - open decrypts under the record's own kid and the binding it is asked to
 *     open for. A binding differing in any field, any tampered iv or
 *     ciphertext byte, a non-canonical encoding and a kid the keyring no longer
 *     holds are all the one answer `unopenable`, which carries nothing.
 *
 * Rotation: a new active kid seals every new record while the retired kids
 * stay in the keyring, opening the records sealed under them, until the
 * custody max has elapsed; a record whose kid was dropped is unopenable.
 */

import { err, ok } from "@fuguejs/framework";
import { base64url } from "../domain/base64url.js";
import { keyOf } from "../domain/custody-keyring.js";
import { custodyAadOf } from "../domain/delegated-custody.js";
import type { CustodyBinding, CustodyCipher, SealedFor, SealedRefreshCredential } from "../domain/delegated-custody-contract.js";
import { redactSecret, revealSecret } from "../domain/redacted-secret.js";
import type { CustodyKeyring } from "../domain/run-authority-contract.js";

const IV_BYTES = 12;
const TAG_BITS = 128;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Unpadded base64url that re-encodes to itself, else undefined. Buffer decodes
 * leniently (skipping foreign characters and padding, ignoring unused trailing
 * bits); the round-trip refuses every such text, so one byte string has one
 * accepted spelling.
 */
const decodeBase64url = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  const bytes = new Uint8Array(Buffer.from(text, "base64url"));
  return base64url(bytes) === text ? bytes : undefined;
};

const gcm = (iv: Uint8Array<ArrayBuffer>, binding: CustodyBinding): AesGcmParams => ({
  name: "AES-GCM",
  iv,
  // A copy: WebCrypto takes an ArrayBuffer-backed view, custodyAadOf answers any Uint8Array.
  additionalData: new Uint8Array(custodyAadOf(binding)),
  tagLength: TAG_BITS,
});

/** An authentication failure (wrong key, AAD, iv or ciphertext) is WebCrypto's OperationError; anything else is a defect. */
const decryptOrUndefined = async (
  params: AesGcmParams,
  key: CryptoKey,
  ciphertext: Uint8Array<ArrayBuffer>,
): Promise<ArrayBuffer | undefined> => {
  try {
    return await crypto.subtle.decrypt(params, key, ciphertext);
  } catch (error) {
    if (error instanceof DOMException && error.name === "OperationError") return undefined;
    throw error;
  }
};

/** An AES-GCM key over a keyring's raw bytes: every key the keyring hands out is already a fresh copy, so it is imported as is. */
const aesKeyOf = (raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);

export const createCustodyCipher = (keyring: CustodyKeyring): CustodyCipher => {
  /**
   * Each kid's imported key, imported when the kid is first used and shared by
   * every later seal or open under it, concurrent ones included (the pending
   * import is what is held). Only kids the keyring holds are imported, so the
   * cache never outgrows the keyring. A failed import is not kept: the next
   * use imports again.
   */
  const imported = new Map<string, Promise<CryptoKey>>();

  /**
   * `kid`'s imported key, its bytes read through the keyring's one lookup
   * (keyOf) on a miss only. A kid the keyring does not hold imports nothing and
   * answers undefined.
   */
  const importedKeyOf = (kid: string): Promise<CryptoKey> | undefined => {
    const held = imported.get(kid);
    if (held !== undefined) return held;
    const raw = keyOf(keyring, kid);
    if (raw === undefined) return undefined;
    const key = aesKeyOf(raw);
    imported.set(kid, key);
    key.catch(() => imported.delete(kid));
    return key;
  };

  return {
    seal: async (binding, plaintext) => {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      // The keyring carries its active kid with that kid's key (CT-1, #73), so this lookup never misses.
      const key = importedKeyOf(keyring.active.kid);
      if (key === undefined) throw new Error("custody cipher: the keyring's active kid has no key (a CustodyKeyring defect)");
      const ciphertext = await crypto.subtle.encrypt(gcm(iv, binding), await key, encoder.encode(revealSecret(plaintext)));
      const credential: SealedRefreshCredential = { kid: keyring.active.kid, iv: base64url(iv), ciphertext: base64url(new Uint8Array(ciphertext)) };
      return { binding, credential } as SealedFor;
    },

    open: async (binding, sealed) => {
      const iv = decodeBase64url(sealed.iv);
      const ciphertext = decodeBase64url(sealed.ciphertext);
      if (iv?.length !== IV_BYTES || ciphertext === undefined) return err("unopenable");
      // The record's own kid, active or retired; a kid the keyring does not hold is refused before any import.
      const key = importedKeyOf(sealed.kid);
      if (key === undefined) return err("unopenable");
      const plaintext = await decryptOrUndefined(gcm(iv, binding), await key, ciphertext);
      return plaintext === undefined ? err("unopenable") : ok(redactSecret(decoder.decode(plaintext)));
    },
  };
};
