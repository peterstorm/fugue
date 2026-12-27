/**
 * Tests for the domain's read-only collections (domain/frozen-collections.ts).
 *
 * frozenMapOf and frozenSetOf copy their source (the builder's alias is cut),
 * keep its order, stay a real Map and Set (so deep equality and instanceof
 * hold) and refuse every mutation through their own methods. copyingMapOf owns
 * its entries privately and answers a copy on every read, so neither the
 * source, a returned value nor an intrinsic Map method can change it.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { copyingMapOf, frozenMapOf, frozenSetOf } from "../frozen-collections.js";

/** The collection as a writable one would be cast: the calls a holder that reached past the read-only type could attempt. */
const asWritableMap = <K, V>(map: ReadonlyMap<K, V>): Map<K, V> => map as Map<K, V>;
const asWritableSet = <T>(set: ReadonlySet<T>): Set<T> => set as Set<T>;

const entriesArb = fc.uniqueArray(fc.tuple(fc.string(), fc.integer()), { selector: ([key]) => key, maxLength: 12 });

describe("frozenMapOf", () => {
  it("copies entries in order, ignores later mutation of the source, and every mutator throws TypeError", () => {
    const source = new Map([["b", 2], ["a", 1]]);
    const frozen = frozenMapOf(source);
    source.set("c", 3);
    source.delete("b");
    expect([...frozen]).toEqual([["b", 2], ["a", 1]]);
    expect(() => asWritableMap(frozen).set("d", 4)).toThrow(TypeError);
    expect(() => asWritableMap(frozen).set("a", 9)).toThrow(TypeError);
    expect(() => asWritableMap(frozen).delete("a")).toThrow(TypeError);
    expect(() => asWritableMap(frozen).clear()).toThrow(TypeError);
    expect([...frozen]).toEqual([["b", 2], ["a", 1]]);
  });

  it("stays a Map: frozen, instanceof Map, and deep-equal to a plain Map of the same entries", () => {
    const frozen = frozenMapOf(new Map([["a", 1]]));
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(frozen instanceof Map).toBe(true);
    expect(frozen).toEqual(new Map([["a", 1]]));
    expect(frozen).not.toEqual(new Map([["a", 2]]));
  });

  it("preserves every source's entries and their order", async () => {
    await fc.assert(
      fc.property(entriesArb, (entries) => {
        const frozen = frozenMapOf(new Map(entries));
        expect([...frozen]).toEqual(entries);
        expect(frozen.size).toBe(entries.length);
      }),
    );
  });
});

describe("frozenSetOf", () => {
  it("copies values in order, ignores later mutation of the source, and every mutator throws TypeError", () => {
    const source = new Set(["b", "a"]);
    const frozen = frozenSetOf(source);
    source.add("c");
    source.delete("b");
    expect([...frozen]).toEqual(["b", "a"]);
    expect(() => asWritableSet(frozen).add("d")).toThrow(TypeError);
    expect(() => asWritableSet(frozen).add("a")).toThrow(TypeError);
    expect(() => asWritableSet(frozen).delete("a")).toThrow(TypeError);
    expect(() => asWritableSet(frozen).clear()).toThrow(TypeError);
    expect([...frozen]).toEqual(["b", "a"]);
  });

  it("stays a Set: frozen, instanceof Set, and deep-equal to a plain Set of the same values", () => {
    const frozen = frozenSetOf(new Set(["a"]));
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(frozen instanceof Set).toBe(true);
    expect(frozen).toEqual(new Set(["a"]));
    expect(frozen).not.toEqual(new Set(["b"]));
  });

  it("preserves every source's values and their order", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.string(), { maxLength: 12 }), (values) => {
        expect([...frozenSetOf(new Set(values))]).toEqual(values);
      }),
    );
  });
});

describe("copyingMapOf", () => {
  const bytes = (fill: number): Uint8Array => new Uint8Array(4).fill(fill);
  const copyBytes = (value: Uint8Array): Uint8Array => new Uint8Array(value);

  it("copies entries in order at construction: later mutation of the source or its values changes nothing", () => {
    const value = bytes(1);
    const source = new Map([["k2", value], ["k1", bytes(2)]]);
    const view = copyingMapOf(source, copyBytes);
    source.delete("k2");
    source.set("k3", bytes(3));
    value.fill(0);
    expect([...view.keys()]).toEqual(["k2", "k1"]);
    expect(view.get("k2")).toEqual(bytes(1));
  });

  it("answers a copy on every read, so overwriting what a read returned changes nothing", () => {
    const view = copyingMapOf(new Map([["k", bytes(5)]]), copyBytes);
    view.get("k")?.fill(0);
    for (const [, v] of view) v.fill(0);
    for (const v of view.values()) v.fill(0);
    for (const [, v] of view.entries()) v.fill(0);
    view.forEach((v) => v.fill(0));
    expect(view.get("k")).toEqual(bytes(5));
  });

  it("reads like the source: size, has, get, keys and forEach's map argument", () => {
    const view = copyingMapOf(new Map([["a", bytes(1)], ["b", bytes(2)]]), copyBytes);
    expect(view.size).toBe(2);
    expect(view.has("a")).toBe(true);
    expect(view.has("z")).toBe(false);
    expect(view.get("z")).toBeUndefined();
    const seen: string[] = [];
    view.forEach((_v, key, map) => {
      seen.push(key);
      expect(map).toBe(view);
    });
    expect(seen).toEqual(["a", "b"]);
  });

  it("is frozen, has no mutator, and no intrinsic Map method reaches its entries", () => {
    const view = copyingMapOf(new Map([["a", bytes(1)]]), copyBytes);
    expect(Object.isFrozen(view)).toBe(true);
    expect(() => asWritableMap(view).set("b", bytes(2))).toThrow(TypeError);
    expect(() => asWritableMap(view).delete("a")).toThrow(TypeError);
    expect(() => asWritableMap(view).clear()).toThrow(TypeError);
    expect(() => Map.prototype.set.call(view, "b", bytes(2))).toThrow(TypeError);
    expect(() => Map.prototype.delete.call(view, "a")).toThrow(TypeError);
    expect([...view.keys()]).toEqual(["a"]);
  });
});
