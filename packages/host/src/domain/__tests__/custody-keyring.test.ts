/**
 * Tests for the custody keyring (domain/custody-keyring.ts), the one builder
 * of CustodyKeyring: its grammar (every key canonical base64 of exactly 32
 * bytes, the active kid one of them, diagnostics naming kids and never key
 * material) and its immutability after the parse (no kid can be added,
 * replaced or dropped, and no key byte overwritten), so the invariant the brand
 * names holds for the keyring's whole life.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { parseCustodyKeyring } from "../custody-keyring.js";
import type { CustodyKeyring } from "../run-authority-contract.js";
import { unwrap } from "./fixtures.js";

const KEY_32 = Buffer.alloc(32, 5).toString("base64");
const KEY_31 = Buffer.alloc(31, 5).toString("base64");
const KEY_33 = Buffer.alloc(33, 5).toString("base64");

const keyringOf = (active: string, keys: Readonly<Record<string, string>>): CustodyKeyring =>
  unwrap(parseCustodyKeyring({ active, keys }));

describe("parseCustodyKeyring — the keyring grammar", () => {
  it("parses the active kid and every kid's decoded key, in the order the keys are listed", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: Buffer.alloc(32, 9).toString("base64") });
    expect(keyring.active.kid).toBe("k2");
    expect(keyring.active.key).toEqual(new Uint8Array(32).fill(9));
    expect([...keyring.keys.keys()]).toEqual(["k1", "k2"]);
    expect(keyring.keys.get("k1")).toEqual(new Uint8Array(32).fill(5));
    expect(keyring.keys.get("k2")).toEqual(new Uint8Array(32).fill(9));
  });

  it("round trip: any 32 bytes, base64-encoded, parse back to exactly those bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (bytes) => {
        const keyring = keyringOf("k", { k: Buffer.from(bytes).toString("base64") });
        expect(keyring.keys.get("k")).toEqual(bytes);
      }),
    );
  });

  it.each([
    ["no keys", { active: "k1", keys: {} }, "DELEGATED_CUSTODY_KEYS must hold at least one key"],
    ["a 31-byte key", { active: "k1", keys: { k1: KEY_31 } }, "DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: k1)"],
    ["a 33-byte key", { active: "k1", keys: { k1: KEY_33 } }, "DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: k1)"],
    ["a key that is not base64", { active: "k1", keys: { k1: "!".repeat(44) } }, "DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: k1)"],
    ["a non-canonical spelling of 32 bytes", { active: "k1", keys: { k1: `${KEY_32.slice(0, -2)}B=` } }, "DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: k1)"],
    ["an unpadded spelling of 32 bytes", { active: "k1", keys: { k1: KEY_32.replace(/=+$/, "") } }, "DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: k1)"],
    ["two bad kids among a good one", { active: "k1", keys: { k1: KEY_32, k2: KEY_31, k3: "x" } }, "DELEGATED_CUSTODY_KEYS keys must each be base64 of exactly 32 bytes (not: k2, k3)"],
    ["an active kid outside the keys", { active: "k9", keys: { k1: KEY_32 } }, "DELEGATED_CUSTODY_KEYS active kid 'k9' is not one of its keys"],
    ["an inherited name as the active kid", { active: "toString", keys: { k1: KEY_32 } }, "DELEGATED_CUSTODY_KEYS active kid 'toString' is not one of its keys"],
  ])("refuses %s with a diagnostic naming kids, never key material", (_case, shape, message) => {
    const parsed = parseCustodyKeyring(shape);
    expect(parsed).toEqual({ ok: false, error: message });
    for (const material of [KEY_31, KEY_32, KEY_33]) expect(message).not.toContain(material);
  });
});

describe("parseCustodyKeyring — immutable after the parse", () => {
  /** The keyring's keys as a writable Map would expose them: the calls a holder could attempt. */
  const asWritable = (keyring: CustodyKeyring): Map<string, Uint8Array> => keyring.keys as unknown as Map<string, Uint8Array>;

  it("refuses to add, replace, drop or clear a kid, and keeps every key after the attempts", () => {
    const keyring = keyringOf("k1", { k1: KEY_32 });
    expect(() => asWritable(keyring).set("k9", new Uint8Array(32))).toThrow();
    expect(() => asWritable(keyring).set("k1", new Uint8Array(32))).toThrow();
    expect(() => asWritable(keyring).delete("k1")).toThrow();
    expect(() => asWritable(keyring).clear()).toThrow();
    expect([...keyring.keys.keys()]).toEqual(["k1"]);
    expect(keyring.keys.get("k1")).toEqual(new Uint8Array(32).fill(5));
  });

  it("hands out copies: overwriting the bytes a read returned leaves the keyring's key unchanged", () => {
    const keyring = keyringOf("k1", { k1: KEY_32 });
    keyring.keys.get("k1")?.fill(0);
    for (const [, key] of keyring.keys) key.fill(0);
    for (const key of keyring.keys.values()) key.fill(0);
    keyring.keys.forEach((key) => key.fill(0));
    expect(keyring.keys.get("k1")).toEqual(new Uint8Array(32).fill(5));
  });

  it("keeps the active kid: the keyring, its active pair and its key map are frozen, so rewriting the active kid or the map fails", () => {
    const keyring = keyringOf("k1", { k1: KEY_32, k2: KEY_32 });
    expect(Object.isFrozen(keyring)).toBe(true);
    expect(Object.isFrozen(keyring.active)).toBe(true);
    expect(Object.isFrozen(keyring.keys)).toBe(true);
    expect(Reflect.set(keyring, "active", { kid: "k2", key: new Uint8Array(32) })).toBe(false);
    expect(Reflect.set(keyring.active, "kid", "k2")).toBe(false);
    expect(Reflect.set(keyring, "keys", new Map())).toBe(false);
    expect(keyring.active.kid).toBe("k1");
    expect([...keyring.keys.keys()]).toEqual(["k1", "k2"]);
  });

  it("#73: carries the active kid's own key, read as a copy, so no holder can overwrite the key it seals under", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: Buffer.alloc(32, 9).toString("base64") });
    expect<Uint8Array | undefined>(keyring.active.key).toEqual(keyring.keys.get("k2"));
    keyring.active.key.fill(0);
    expect(Reflect.set(keyring.active, "key", new Uint8Array(32))).toBe(false);
    expect(keyring.active.key).toEqual(new Uint8Array(32).fill(9));
    expect(keyring.active.key).not.toBe(keyring.active.key);
  });

  it("#73: a keyring is built only by the parse; the pre-#73 forged shape, an active kid with no key, does not compile", () => {
    const keys: ReadonlyMap<string, Uint8Array> = new Map([["k1", new Uint8Array(32)]]);
    // @ts-expect-error an active kid alone is not an active key: CustodyKeyring carries { kid, key }
    const forged = { active: "k1", keys } as CustodyKeyring;
    expect(forged.keys.size).toBe(1);
  });

  it("answers the ReadonlyMap reads: size, has, and the entries' kids", () => {
    const keyring = keyringOf("k1", { k1: KEY_32, k2: KEY_32 });
    expect(keyring.keys.size).toBe(2);
    expect(keyring.keys.has("k2")).toBe(true);
    expect(keyring.keys.has("k3")).toBe(false);
    expect(keyring.keys.get("k3")).toBeUndefined();
    expect([...keyring.keys.entries()].map(([kid]) => kid)).toEqual(["k1", "k2"]);
  });
});
