/**
 * Tests for the custody keyring (domain/custody-keyring.ts), the one builder
 * of CustodyKeyring and its one lookup (keyOf): its grammar (every key
 * canonical base64 of exactly 32 bytes, the active kid one of them,
 * diagnostics naming kids and never key material), its shape (the active kid
 * with its key, the retired kids apart from it, so no second copy of the
 * active key can diverge), and its immutability after the parse (no kid can
 * be added, replaced or dropped, and no key byte overwritten), so the
 * invariant the brand names holds for the keyring's whole life.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { keyOf, parseCustodyKeyring } from "../custody-keyring.js";
import type { CustodyKeyring } from "../run-authority-contract.js";
import { unwrap } from "./fixtures.js";

const KEY_32 = Buffer.alloc(32, 5).toString("base64");
const KEY_31 = Buffer.alloc(31, 5).toString("base64");
const KEY_33 = Buffer.alloc(33, 5).toString("base64");
const KEY_32_NINES = Buffer.alloc(32, 9).toString("base64");

const keyringOf = (active: string, keys: Readonly<Record<string, string>>): CustodyKeyring =>
  unwrap(parseCustodyKeyring({ active, keys }));

/** The retired keys read by any kid, as a row names one: widened, not cast, since a kid the keyring lacks finds nothing. */
const retiredOf = (keyring: CustodyKeyring): ReadonlyMap<string, Uint8Array> => keyring.retired;

describe("parseCustodyKeyring — the keyring grammar", () => {
  it("parses the active kid with its key, and every other kid as retired, in the order the keys are listed", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: KEY_32_NINES, k3: KEY_32 });
    expect<string>(keyring.active.kid).toBe("k2");
    expect(keyring.active.key).toEqual(new Uint8Array(32).fill(9));
    expect<readonly string[]>([...keyring.retired.keys()]).toEqual(["k1", "k3"]);
    expect(retiredOf(keyring).get("k1")).toEqual(new Uint8Array(32).fill(5));
  });

  it("round trip: any 32 bytes, base64-encoded, parse back to exactly those bytes", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (bytes) => {
        const keyring = keyringOf("k", { k: Buffer.from(bytes).toString("base64") });
        expect(keyOf(keyring, "k")).toEqual(bytes);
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

// ── keyOf: the one lookup of a kid's key ─────────────────────────────────────

/** A kid as an operator might name one. */
const kidArb = fc.stringMatching(/^[a-z0-9-]{1,8}$/);
/** Names an object inherits: a lookup that read them off a record would find a "key". */
const PROTOTYPE_NAMES = ["toString", "constructor", "hasOwnProperty", "__proto__", "valueOf"] as const;

/** One to five distinct kids, each with its own 32 bytes, and the one of them that is active. */
const keyringArb = fc
  .uniqueArray(fc.tuple(kidArb, fc.uint8Array({ minLength: 32, maxLength: 32 })), { minLength: 1, maxLength: 5, selector: ([kid]) => kid })
  .chain((entries) => fc.record({ entries: fc.constant(entries), active: fc.constantFrom(...entries.map(([kid]) => kid)) }));

/** The keyring DELEGATED_CUSTODY_KEYS would spell for those kids and that active kid, parsed. */
const keyringFrom = ({ entries, active }: { readonly entries: readonly (readonly [string, Uint8Array])[]; readonly active: string }): CustodyKeyring =>
  keyringOf(active, Object.fromEntries(entries.map(([kid, bytes]) => [kid, Buffer.from(bytes).toString("base64")])));

describe("keyOf — the active key and every retired key, and nothing else", () => {
  it("finds each configured kid's own bytes, the active kid's being the active key, and nothing for any other kid", async () => {
    await fc.assert(
      fc.property(keyringArb, fc.oneof(kidArb, fc.constantFrom(...PROTOTYPE_NAMES)), ({ entries, active }, other) => {
        const keyring = keyringFrom({ entries, active });
        expect(keyOf(keyring, active)).toEqual(keyring.active.key);
        for (const [kid, bytes] of entries) expect(keyOf(keyring, kid)).toEqual(bytes);
        if (!entries.some(([kid]) => kid === other)) expect(keyOf(keyring, other)).toBeUndefined();
      }),
    );
  });

  it("the active kid is never retired: retired holds exactly the other configured kids, so no second copy of the active key exists", async () => {
    await fc.assert(
      fc.property(keyringArb, ({ entries, active }) => {
        const keyring = keyringFrom({ entries, active });
        expect(retiredOf(keyring).has(active)).toBe(false);
        expect<readonly string[]>([...keyring.retired.keys()].sort()).toEqual(entries.map(([kid]) => kid).filter((kid) => kid !== active).sort());
      }),
    );
  });

  it("answers a fresh copy on every read: overwriting one leaves the keyring's key unchanged", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: KEY_32_NINES });
    for (const kid of ["k1", "k2"]) {
      const read = keyOf(keyring, kid);
      expect(read).not.toBe(keyOf(keyring, kid));
      read?.fill(0);
    }
    expect(keyOf(keyring, "k1")).toEqual(new Uint8Array(32).fill(5));
    expect(keyOf(keyring, "k2")).toEqual(new Uint8Array(32).fill(9));
  });
});

describe("parseCustodyKeyring — immutable after the parse", () => {
  /** The keyring's retired keys as a writable Map would expose them: the calls a holder could attempt. */
  const asWritable = (keyring: CustodyKeyring): Map<string, Uint8Array> => keyring.retired as unknown as Map<string, Uint8Array>;

  it("refuses to add, replace, drop or clear a retired kid, and keeps every key after the attempts", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: KEY_32_NINES });
    expect(() => asWritable(keyring).set("k9", new Uint8Array(32))).toThrow();
    expect(() => asWritable(keyring).set("k1", new Uint8Array(32))).toThrow();
    expect(() => asWritable(keyring).delete("k1")).toThrow();
    expect(() => asWritable(keyring).clear()).toThrow();
    expect<readonly string[]>([...keyring.retired.keys()]).toEqual(["k1"]);
    expect(keyOf(keyring, "k1")).toEqual(new Uint8Array(32).fill(5));
  });

  it("hands out copies: overwriting the bytes a read of the retired keys returned leaves the keyring's key unchanged", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: KEY_32_NINES });
    retiredOf(keyring).get("k1")?.fill(0);
    for (const [, key] of keyring.retired) key.fill(0);
    for (const key of keyring.retired.values()) key.fill(0);
    keyring.retired.forEach((key) => key.fill(0));
    expect(retiredOf(keyring).get("k1")).toEqual(new Uint8Array(32).fill(5));
  });

  it("keeps the active kid: the keyring, its active pair and its retired map are frozen, so rewriting the active kid or the map fails", () => {
    const keyring = keyringOf("k1", { k1: KEY_32, k2: KEY_32 });
    expect(Object.isFrozen(keyring)).toBe(true);
    expect(Object.isFrozen(keyring.active)).toBe(true);
    expect(Object.isFrozen(keyring.retired)).toBe(true);
    expect(Reflect.set(keyring, "active", { kid: "k2", key: new Uint8Array(32) })).toBe(false);
    expect(Reflect.set(keyring.active, "kid", "k2")).toBe(false);
    expect(Reflect.set(keyring, "retired", new Map())).toBe(false);
    expect<string>(keyring.active.kid).toBe("k1");
    expect<readonly string[]>([...keyring.retired.keys()]).toEqual(["k2"]);
  });

  it("#73: carries the active kid's own key, read as a fresh copy, so no holder can overwrite the key it seals under", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: KEY_32_NINES });
    keyring.active.key.fill(0);
    expect(Reflect.set(keyring.active, "key", new Uint8Array(32))).toBe(false);
    expect(keyring.active.key).toEqual(new Uint8Array(32).fill(9));
    expect(keyring.active.key).not.toBe(keyring.active.key);
  });

  it("hides every key from enumeration: JSON, spread, Object.assign and structuredClone of the keyring copy kids, never key bytes", () => {
    const keyring = keyringOf("k2", { k1: KEY_32, k2: KEY_32_NINES });
    expect(JSON.stringify(keyring)).toBe('{"active":{"kid":"k2"},"retired":{}}');
    expect(Object.keys({ ...keyring.active })).toEqual(["kid"]);
    expect(Object.keys(Object.assign({}, keyring.active))).toEqual(["kid"]);
    expect(Object.keys({ ...keyring.retired })).toEqual([]);
    const cloned = structuredClone(keyring);
    expect(Object.keys(cloned.active)).toEqual(["kid"]);
    expect(Object.keys(cloned.retired)).toEqual([]);
    // The key is still read on request, as a fresh copy.
    expect(keyring.active.key).toEqual(new Uint8Array(32).fill(9));
  });

  it("#73: a keyring is built only by the parse; neither the pre-#73 shape nor one holding the active key twice compiles", () => {
    const keys: ReadonlyMap<string, Uint8Array> = new Map([["k1", new Uint8Array(32)]]);
    // @ts-expect-error an active kid alone is not an active key: CustodyKeyring carries { kid, key }
    const kidOnly = { active: "k1", retired: keys } as CustodyKeyring;
    // @ts-expect-error the active key lives once, in `active`: a map of every kid, the active one included, is not a keyring
    const twice = { active: { kid: "k1", key: new Uint8Array(32) }, keys } as CustodyKeyring;
    expect([kidOnly, twice]).toHaveLength(2);
  });

  it("answers the ReadonlyMap reads over the retired kids: size, has, and the entries' kids", () => {
    const keyring = keyringOf("k3", { k1: KEY_32, k2: KEY_32, k3: KEY_32 });
    expect(keyring.retired.size).toBe(2);
    expect(retiredOf(keyring).has("k2")).toBe(true);
    expect(retiredOf(keyring).has("k3")).toBe(false);
    expect(retiredOf(keyring).get("k9")).toBeUndefined();
    expect<readonly string[]>([...keyring.retired.entries()].map(([kid]) => kid)).toEqual(["k1", "k2"]);
  });
});
