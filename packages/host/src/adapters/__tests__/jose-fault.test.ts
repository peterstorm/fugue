import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { errors } from "jose";
import { joseFaultKind } from "../jose-fault.js";

/** jose's own errors that say the keys could not be fetched or read. */
const KEY_SOURCE_FAULTS: readonly string[] = [errors.JOSEError.code, errors.JWKSTimeout.code, errors.JWKSInvalid.code];
const ALL_CODES = Object.values(errors).map((error) => error.code);

const OUTAGE_WORDS = ["network", "fetch failed", "ENOTFOUND", "ECONNREFUSED", "timed out", "unable to connect", "Expected 200 OK from the JSON Web Key Set"];

describe("joseFaultKind", () => {
  it("covers jose's errors: some are the key source's fault, most are the token's", () => {
    expect(ALL_CODES).toEqual(expect.arrayContaining([...KEY_SOURCE_FAULTS]));
    expect(ALL_CODES.length).toBeGreaterThan(KEY_SOURCE_FAULTS.length);
  });

  it("decides an error of jose by its code, whatever its message says: a token can put words in it", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...ALL_CODES), fc.string(), fc.constantFrom("", ...OUTAGE_WORDS), (code, text, word) => {
        const kind = joseFaultKind(Object.assign(new Error(`${text}${word}${text}`), { code }));
        expect(kind).toBe(KEY_SOURCE_FAULTS.includes(code) ? "unavailable" : "invalid");
      }),
    );
  });

  it.each([
    ["undici, on a failed fetch", new TypeError("fetch failed")],
    ["Node, when the name does not resolve", new Error("getaddrinfo ENOTFOUND realm.example")],
    ["Node, when the connection is refused", new Error("connect ECONNREFUSED")],
    ["Bun, when the connection is refused", Object.assign(new Error("socket"), { code: "ConnectionRefused" })],
    ["Bun, when the connection closes", Object.assign(new Error("socket"), { code: "ConnectionClosed" })],
    ["Bun, when no socket opens", Object.assign(new Error("socket"), { code: "FailedToOpenSocket" })],
    ["a fetch error that only its message describes", new Error("Unable to connect. Is the computer able to access the url?")],
  ])("reports a failed fetch as unavailable (%s)", (_source, error) => {
    expect(joseFaultKind(error)).toBe("unavailable");
  });

  it("fails closed on anything it does not know", () => {
    for (const unknown of [new Error("unexpected token type"), "opaque", undefined, null]) expect(joseFaultKind(unknown)).toBe("invalid");
  });
});
