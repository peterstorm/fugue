/**
 * Key material as the host's keyring env values spell it: canonical base64 of
 * an exact byte length. The custody keyring (DELEGATED_CUSTODY_KEYS) and the
 * token-store keyring (FUGUE_TOKEN_STORE_KEYS) both decode their keys here, so
 * one grammar answers what a valid key looks like, and both hand out keys
 * through `copyKeyBytes`, so no caller can mutate a keyring's key. Pure.
 */

/** A copy of key bytes: what a keyring hands out, so its own stay unchanged. */
export const copyKeyBytes = (key: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(key);

/**
 * Canonical base64 of exactly `length` bytes, decoded. Anything else (the wrong
 * length, not base64, a non-canonical spelling such as missing padding) is
 * undefined, so a key that decodes is the key the operator wrote.
 */
export const decodeCanonicalBase64Key = (encoded: string, length: number): Uint8Array<ArrayBuffer> | undefined => {
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length === length && bytes.toString("base64") === encoded ? new Uint8Array(bytes) : undefined;
};
