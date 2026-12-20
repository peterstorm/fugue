/**
 * base64url encoding (RFC 4648 §5, unpadded) — one definition for the host's
 * secret minters (team tokens, Redis ACL passwords), so they cannot diverge.
 *
 * The byte→binary-string step is a loop, not `String.fromCharCode(...bytes)`:
 * the spread form overflows the call-argument limit on large inputs.
 */
export const base64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
