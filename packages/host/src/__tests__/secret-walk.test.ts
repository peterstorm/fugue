/**
 * Positive controls for the leak detector (fixtures/secret-walk.ts): every
 * leak test that asserts `stringsContaining(...)` is empty is only as strong
 * as the walk, so the walk is shown to find a secret wherever one can sit,
 * none in a clean value, and to refuse what it cannot see inside.
 */

import { describe, expect, it } from "bun:test";
import { frozenMapOf, frozenSetOf } from "../domain/frozen-collections.js";
import { stringsContaining } from "./fixtures/secret-walk.js";

/** A JWT-shaped secret and its payload segment, the two needles a bearer leak test passes. */
const PAYLOAD = "eyJzdWIiOiJ3YWxrIn0";
const TOKEN = `eyJhbGciOiJSUzI1NiJ9.${PAYLOAD}.d2Fsay1zaWduYXR1cmU`;
const SECRETS = [TOKEN, PAYLOAD] as const;

describe("stringsContaining finds every copy of a secret", () => {
  const nonEnumerable: object = Object.defineProperty({}, "hidden", { value: `Bearer ${TOKEN}`, enumerable: false });
  const cyclic: { self?: unknown; token: string } = { token: TOKEN };
  cyclic.self = cyclic;
  const leaks: readonly (readonly [string, unknown])[] = [
    ["the bare secret", { a: TOKEN }],
    ["a Bearer header value", { a: `Bearer ${TOKEN}` }],
    ["a JSON copy", { a: JSON.stringify({ t: TOKEN }) }],
    ["the second secret alone", { a: PAYLOAD }],
    ["a nested array", { a: [["x", [TOKEN]]] }],
    ["a Map value", { a: new Map([["k", TOKEN]]) }],
    ["a Map key", { a: new Map([[TOKEN, 1]]) }],
    ["a Set member", { a: new Set(["x", TOKEN]) }],
    ["a frozen domain Map's value", { a: frozenMapOf(new Map([["k", TOKEN]])) }],
    ["a frozen domain Set's member", { a: frozenSetOf(new Set(["x", TOKEN])) }],
    ["a non-enumerable property", { a: nonEnumerable }],
    ["a symbol-keyed property", { [Symbol("slot")]: TOKEN }],
    ["a property key", { [TOKEN]: true }],
    ["an object that holds itself", cyclic],
  ];

  for (const [where, value] of leaks) {
    it(`finds exactly one copy in ${where}`, () => {
      expect(stringsContaining(value, SECRETS)).toHaveLength(1);
    });
  }

  it("finds a string once however many secrets it holds", () => {
    expect(stringsContaining({ a: TOKEN }, SECRETS)).toEqual([TOKEN]);
  });

  it("finds none in a clean value of every walked shape", () => {
    const clean = {
      sub: "user-walk",
      nested: [["eyJhbGciOiJSUzI1NiJ9"], { n: 1, f: () => TOKEN }],
      map: new Map<unknown, unknown>([["k", "v"], [Symbol("s"), new Set(["x"])]]),
      none: null,
    };
    expect(stringsContaining(clean, SECRETS)).toEqual([]);
  });

  it("refuses an object it cannot see inside, rather than passing it", () => {
    class Holder {
      readonly #token = TOKEN;
      peek(): string {
        return this.#token;
      }
    }
    expect(() => stringsContaining({ a: new Holder() }, SECRETS)).toThrow("cannot see inside a Holder");
  });

  // A subclass of Map or Set is a class instance: its own `#fields` sit
  // outside every entry the walk reads, so it is refused, not walked as a Map.
  it("refuses a Map subclass, whose private field the walk cannot see", () => {
    class TokenMap extends Map<string, string> {
      readonly #token = TOKEN;
      peek(): string {
        return this.#token;
      }
    }
    expect(() => stringsContaining({ a: new TokenMap() }, SECRETS)).toThrow("cannot see inside a TokenMap");
  });

  it("refuses a Set subclass, whose private field the walk cannot see", () => {
    class TokenSet extends Set<string> {
      readonly #token = TOKEN;
      peek(): string {
        return this.#token;
      }
    }
    expect(() => stringsContaining({ a: new TokenSet() }, SECRETS)).toThrow("cannot see inside a TokenSet");
  });

  it("refuses an empty secret, which every string holds", () => {
    expect(() => stringsContaining({ a: "x" }, [""])).toThrow("an empty secret");
  });
});
