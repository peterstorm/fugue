/**
 * Time-based one-time passwords (RFC 6238, HMAC-SHA1, 30-second steps, 6
 * digits by default), as an authenticator app computes them from the secret Entra shows
 * when a third-party app is registered. The live check registers one for the
 * automation employee, whose tenant requires MFA, and answers Entra's code
 * prompts with it. Pure but for the HMAC.
 */

import { createHmac } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A base32 secret's bytes (RFC 4648, case-blind, padding and spaces ignored), or undefined when it is not base32. */
export const base32Bytes = (secret: string): Uint8Array | undefined => {
  const text = secret.toUpperCase().replace(/[\s=]/g, "");
  if (text.length === 0 || [...text].some((c) => !BASE32.includes(c))) return undefined;
  const bits = [...text].map((c) => BASE32.indexOf(c).toString(2).padStart(5, "0")).join("");
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return bytes;
};

/** The code lengths RFC 4226 allows: its 31-bit value stays near uniform modulo 10^6..10^8, not beyond. */
export type Digits = 6 | 7 | 8;

/**
 * The HOTP value (RFC 4226) of `key` at `counter`, as `digits` digits. The
 * counter is a bigint, so a fraction cannot reach it; one outside 0..2^64-1
 * throws a RangeError (an 8-byte counter cannot hold it).
 */
export const hotp = (key: Uint8Array, counter: bigint, digits: Digits = 6): string => {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(counter);
  const mac = createHmac("sha1", key).update(message).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const binary = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return binary.toString().padStart(digits, "0");
};

/** The 30-second step `nowMs` (epoch milliseconds) falls in. */
export const totpStep = (nowMs: number): bigint => BigInt(Math.floor(nowMs / 30_000));

/** The TOTP value of `key` at `nowMs`: HOTP over the 30-second step count. */
export const totp = (key: Uint8Array, nowMs: number, digits: Digits = 6): string => hotp(key, totpStep(nowMs), digits);
