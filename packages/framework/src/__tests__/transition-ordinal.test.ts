// Unit + property tests for the kernel's transition ordinal
// (state-machine/transition-ordinal.ts): the wire parser every durable
// adapter shares, the legacy (absent ⇒ genesis) envelope rule, the successor,
// and the dedup-key preimage's injectivity.

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import {
  GENESIS_TRANSITIONS,
  nextTransitionOrdinal,
  parseCheckpointTransitions,
  parseTransitionOrdinal,
  transitionDedupPreimage,
  type TransitionOrdinal,
} from "../state-machine/transition-ordinal.js";
import { T } from "./_transition-helpers.js";

describe("parseTransitionOrdinal", () => {
  it.each([0, 1, 42, Number.MAX_SAFE_INTEGER])("accepts the non-negative safe integer %p", (n) => {
    const parsed = parseTransitionOrdinal(n);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect<number>(parsed.value).toBe(n);
  });

  it("normalizes -0 to 0, the value JSON persists", () => {
    const parsed = parseTransitionOrdinal(-0);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(Object.is(parsed.value, 0)).toBe(true);
  });

  it.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["numeric string", "3"],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ["undefined", undefined],
    ["null", null],
    ["boolean", true],
    ["bigint", 3n],
    ["object", { valueOf: () => 3 }],
  ])("refuses a %s", (_label, raw) => {
    const parsed = parseTransitionOrdinal(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.kind).toBe("invalid-transition-ordinal");
      expect(parsed.error.message).toContain("transitions must be a non-negative safe integer");
    }
  });
});

describe("parseCheckpointTransitions — legacy envelopes", () => {
  it("reads an envelope without a transitions field (written before ordinals) as genesis", () => {
    expect(parseCheckpointTransitions({ state: "s", context: null })).toEqual({ ok: true, value: GENESIS_TRANSITIONS });
  });

  it("parses a present field", () => {
    expect(parseCheckpointTransitions({ state: "s", context: null, transitions: 9 })).toEqual({ ok: true, value: T(9) });
  });

  it.each([
    ["negative", -1],
    ["fractional", 0.5],
    ["string", "1"],
    ["NaN", Number.NaN],
    ["present but undefined", undefined],
  ])("refuses a present but %s field instead of defaulting it", (_label, transitions) => {
    expect(parseCheckpointTransitions({ state: "s", context: null, transitions }).ok).toBe(false);
  });

  it("reads only an OWN field: an inherited transitions is absent", () => {
    const envelope: object = Object.create({ transitions: 7 });
    expect(parseCheckpointTransitions(envelope)).toEqual({ ok: true, value: GENESIS_TRANSITIONS });
  });
});

describe("nextTransitionOrdinal", () => {
  it("counts one more committed transition", () => {
    expect<number>(nextTransitionOrdinal(GENESIS_TRANSITIONS)).toBe(1);
    expect<number>(nextTransitionOrdinal(T(41))).toBe(42);
  });

  it("refuses to step past the largest safe integer", () => {
    expect(() => nextTransitionOrdinal(T(Number.MAX_SAFE_INTEGER))).toThrow(RangeError);
  });
});

describe("transitionDedupPreimage", () => {
  const ordinalArb = fc.nat().map((n): TransitionOrdinal => T(n));
  // Separator-heavy alphabet: a preimage that merely concatenated fields would
  // collide on exactly these strings.
  const awkward = fc.string({ unit: fc.constantFrom("|", ":", "1", "a", "0", "<", ">"), maxLength: 8 });
  const eventArb = fc.oneof(awkward.map((type) => ({ type })), fc.constant({}), fc.constant(null));

  it("property: distinct (ordinal, prevStateKey, event type) triples never share a preimage", async () => {
    await fc.assert(
      fc.property(ordinalArb, awkward, eventArb, ordinalArb, awkward, eventArb, (o1, k1, e1, o2, k2, e2) => {
        const typeOf = (e: unknown): string =>
          typeof e === "object" && e !== null && "type" in e && typeof e.type === "string" ? e.type : "<event>";
        const same = o1 === o2 && k1 === k2 && typeOf(e1) === typeOf(e2);
        expect(transitionDedupPreimage(o1, k1, e1) === transitionDedupPreimage(o2, k2, e2)).toBe(same);
      }),
      { numRuns: 2_000 },
    );
  });

  it("a state key that absorbs a separator cannot impersonate another split", () => {
    // Without the length prefix both would read "1|a|b|c".
    expect(transitionDedupPreimage(T(1), "a|b", { type: "c" })).not.toBe(
      transitionDedupPreimage(T(1), "a", { type: "b|c" }),
    );
  });

  it("starts with the ordinal's decimal digits, so it never equals a legacy key over a letter-initial state key", () => {
    expect(transitionDedupPreimage(T(0), "running:0", { type: "start" })).toBe("0|9:running:0|start");
  });
});
