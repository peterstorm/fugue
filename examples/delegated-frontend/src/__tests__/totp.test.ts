/**
 * TOTP against RFC 6238's SHA-1 vectors (Appendix B) and RFC 4226's HOTP
 * vectors (Appendix D), and base32 as RFC 4648 encodes it:
 *
 *   - base32 decodes RFC 4648's examples, case-blind, and refuses any other
 *     alphabet; decoding is the inverse of encoding
 *   - every code has exactly the asked digits
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { base32Bytes, hotp, totp } from "../../totp.js";

const RFC_KEY = new TextEncoder().encode("12345678901234567890");

describe("totp", () => {
  test("RFC 4226 Appendix D: HOTP of the reference key at counters 0..9", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expected.forEach((code, counter) => expect(hotp(RFC_KEY, counter)).toBe(code));
  });

  test("RFC 6238 Appendix B: SHA-1 TOTP, 8 digits, at the reference times", () => {
    const vectors: readonly [number, string][] = [
      [59, "94287082"],
      [1111111109, "07081804"],
      [1111111111, "14050471"],
      [1234567890, "89005924"],
      [2000000000, "69279037"],
      [20000000000, "65353130"],
    ];
    for (const [seconds, code] of vectors) expect(totp(RFC_KEY, seconds * 1000, 8)).toBe(code);
  });

  test("every code has exactly the digits asked for", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 10, maxLength: 32 }), fc.nat({ max: 2 ** 40 }), fc.constantFrom(6, 8), (key, now, digits) => {
        expect(totp(key, now, digits)).toMatch(new RegExp(`^\\d{${digits}}$`));
      }),
    );
  });
});

describe("base32Bytes", () => {
  test("RFC 4648 section 10, case-blind, padding ignored", () => {
    const decode = (s: string) => new TextDecoder().decode(base32Bytes(s));
    expect(decode("MZXW6YTBOI======")).toBe("foobar");
    expect(decode("mzxw6ytb")).toBe("fooba");
    expect(decode("MY======")).toBe("f");
  });

  test("decoding is the inverse of encoding, and anything outside the alphabet is refused", () => {
    const encode = (bytes: Uint8Array): string => {
      const bits = [...bytes].map((b) => b.toString(2).padStart(8, "0")).join("");
      const padded = bits.padEnd(Math.ceil(bits.length / 5) * 5, "0");
      return (padded.match(/.{5}/g) ?? []).map((chunk) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(chunk, 2)]).join("");
    };
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 40 }), (bytes) => expect(base32Bytes(encode(bytes))).toEqual(bytes)));
    for (const bad of ["", "0189", "ab!c", "===="]) expect(base32Bytes(bad)).toBeUndefined();
  });
});
