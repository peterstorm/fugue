/**
 * FUGUE_TOKEN_STORE_KEYS parsing (ADR-0113) and the canonical base64 key
 * grammar it shares with the custody keyring.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { decodeCanonicalBase64Key } from "../../domain/base64-key.js";
import { parseTokenStoreKeyring, parseTokenStoreKid } from "../../domain/token-store-keyring.js";

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const keyBytes = fc.uint8Array({ minLength: 32, maxLength: 32 });
const kid = fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/);

describe("decodeCanonicalBase64Key", () => {
  it("round trip: canonical base64 of the right length decodes to its bytes", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 64 }).chain((n) => fc.uint8Array({ minLength: n, maxLength: n })), (bytes) => {
        expect(decodeCanonicalBase64Key(base64(bytes), bytes.length)).toEqual(bytes);
      }),
    );
  });

  it("refuses any string that is not the canonical spelling of exactly that many bytes", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 60 }), fc.integer({ min: 1, max: 40 }), (raw, length) => {
        const decoded = decodeCanonicalBase64Key(raw, length);
        if (decoded !== undefined) {
          expect(decoded.length).toBe(length);
          expect(base64(decoded)).toBe(raw);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("refuses the wrong length, missing padding and whitespace", () => {
    const key = base64(new Uint8Array(32).fill(9));
    expect(decodeCanonicalBase64Key(key, 31)).toBeUndefined();
    expect(decodeCanonicalBase64Key(key.replace(/=+$/, ""), 32)).toBeUndefined();
    expect(decodeCanonicalBase64Key(` ${key}`, 32)).toBeUndefined();
    expect(decodeCanonicalBase64Key(base64(new Uint8Array(16)), 32)).toBeUndefined();
  });
});

describe("parseTokenStoreKid", () => {
  it("accepts exactly 1 to 32 of A-Z a-z 0-9 _ -", async () => {
    await fc.assert(fc.property(kid, (k) => expect(parseTokenStoreKid(k).ok).toBe(true)));
    for (const bad of ["", "a".repeat(33), "has:colon", "has space", "k*", "kid/1", "ké"]) {
      expect(parseTokenStoreKid(bad).ok).toBe(false);
    }
  });
});

describe("parseTokenStoreKeyring", () => {
  it("parses a well-formed keyring: the active kid and every kid's key", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(kid, keyBytes), { minLength: 1, maxLength: 4, selector: ([k]) => k }),
        fc.nat(),
        (entries, pick) => {
          const active = entries[pick % entries.length]![0];
          const parsed = parseTokenStoreKeyring({ active, keys: Object.fromEntries(entries.map(([k, b]) => [k, base64(b)])) });
          if (!parsed.ok) throw new Error(parsed.error);
          expect(parsed.value.active).toBe(active as typeof parsed.value.active);
          expect(parsed.value.activeKey).toEqual(entries.find(([k]) => k === active)![1]);
          expect(parsed.value.keys.size).toBe(entries.length);
          for (const [k, bytes] of entries) expect(parsed.value.keys.get(k as never)).toEqual(bytes);
        },
      ),
    );
  });

  it("no diagnostic echoes key material", async () => {
    await fc.assert(
      fc.property(kid, keyBytes, fc.string({ minLength: 1, maxLength: 50 }), (k, bytes, junk) => {
        const good = base64(bytes);
        const shapes = [
          { active: "missing", keys: { [k]: good } },
          { active: k, keys: { [k]: `${good}${junk}` } },
          { active: k, keys: { [k]: good, "bad kid": good } },
        ];
        for (const shape of shapes) {
          const parsed = parseTokenStoreKeyring(shape);
          expect(parsed.ok).toBe(false);
          if (!parsed.ok) expect(parsed.error).not.toContain(good);
        }
      }),
    );
  });

  it("refuses each malformed keyring, naming the kid and never the key", () => {
    const key = base64(new Uint8Array(32).fill(3));
    const cases: readonly (readonly [string, Parameters<typeof parseTokenStoreKeyring>[0], RegExp])[] = [
      ["no keys", { active: "k1", keys: {} }, /at least one key/],
      ["active kid missing", { active: "k2", keys: { k1: key } }, /active kid 'k2' is not one of its keys/],
      ["kid with a colon", { active: "k1", keys: { k1: key, "a:b": key } }, /kids must each be .*\(not: a:b\)/],
      ["short key", { active: "k1", keys: { k1: base64(new Uint8Array(16)) } }, /exactly 32 bytes \(not: k1\)/],
      ["not base64", { active: "k1", keys: { k1: "!!!" } }, /exactly 32 bytes \(not: k1\)/],
    ];
    for (const [, shape, message] of cases) {
      const parsed = parseTokenStoreKeyring(shape);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toMatch(message);
        expect(parsed.error).not.toContain(key);
      }
    }
  });

  it("is frozen, and its keys cannot be changed through what it hands out", () => {
    const bytes = new Uint8Array(32).fill(5);
    const parsed = parseTokenStoreKeyring({ active: "k1", keys: { k1: base64(bytes) } });
    if (!parsed.ok) throw new Error(parsed.error);
    const ring = parsed.value;
    expect(Object.isFrozen(ring)).toBe(true);
    ring.keys.get(ring.active)!.fill(0);
    ring.activeKey.fill(0);
    expect(ring.keys.get(ring.active)).toEqual(bytes);
    expect(ring.activeKey).toEqual(bytes);
  });

  it("defaults its scope to master and keeps an explicit tenant scope (#229)", () => {
    const key = base64(new Uint8Array(32).fill(5));
    const master = parseTokenStoreKeyring({ active: "k1", keys: { k1: key } });
    const tenant = parseTokenStoreKeyring({ active: "k1", scope: "tenant", keys: { k1: key } });
    expect(master.ok).toBe(true);
    expect(tenant.ok).toBe(true);
    if (master.ok) expect(master.value.scope).toBe("master");
    if (tenant.ok) expect(tenant.value.scope).toBe("tenant");
  });
});
