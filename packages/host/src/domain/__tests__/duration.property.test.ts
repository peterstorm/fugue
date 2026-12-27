/**
 * Property tests for duration.ts: the only EpochMs and DurationMs builders and
 * the only instant arithmetic of the identity subsystem.
 *
 * - durationOfSeconds(s) is exactly s × 1000 ms
 * - addDuration is exact on integer ms and monotone in both arguments
 * - remainingUntil(addDuration(t, d), t) = d, and remainingUntil is never negative
 * - every builder (and arithmetic that would leave the domain) throws on NaN,
 *   ±Infinity and negatives: a defect, never a value
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { addDuration, durationOfMs, durationOfSeconds, epochMsOf, remainingUntil } from "../duration.js";

// ── Arbitraries ──────────────────────────────────────────────────────────────

/** Integer ms up to 2^52, so any sum of two stays an exactly representable integer. */
const exactMs = fc.integer({ min: 0, max: 2 ** 52 });
/** Integer seconds whose ms value is still an exact integer. */
const exactSeconds = fc.integer({ min: 0, max: Math.floor(2 ** 52 / 1000) });
/** Any finite, non-negative double: the builders' whole domain. */
const finiteNonNegative = fc.double({ min: 0, max: Number.MAX_VALUE, noNaN: true });
/** Every value outside the builders' domain. */
const outOfDomain = fc.oneof(
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  fc.double({ min: -Number.MAX_VALUE, max: -Number.MIN_VALUE, noNaN: true }),
  fc.integer({ min: Number.MIN_SAFE_INTEGER, max: -1 }),
);

const builders = [
  ["epochMsOf", epochMsOf],
  ["durationOfMs", durationOfMs],
  ["durationOfSeconds", durationOfSeconds],
] as const;

// ── Builders ─────────────────────────────────────────────────────────────────

describe("duration builders", () => {
  test("epochMsOf and durationOfMs keep every finite, non-negative ms value unchanged", async () => {
    await fc.assert(
      fc.property(finiteNonNegative, (ms) => {
        expect<number>(epochMsOf(ms)).toBe(ms);
        expect<number>(durationOfMs(ms)).toBe(ms);
      }),
    );
  });

  test("durationOfSeconds(s) is s × 1000 ms", async () => {
    await fc.assert(
      fc.property(exactSeconds, (seconds) => {
        expect<number>(durationOfSeconds(seconds)).toBe(seconds * 1000);
        expect<number>(durationOfSeconds(seconds) / 1000).toBe(seconds);
      }),
    );
  });

  test("durationOfSeconds agrees with durationOfMs on fractional seconds", () => {
    expect<number>(durationOfSeconds(1.5)).toBe(durationOfMs(1500));
    expect<number>(durationOfSeconds(0.001)).toBe(durationOfMs(1));
  });

  test("zero is inside every builder's domain", () => {
    expect<number>(epochMsOf(0)).toBe(0);
    expect<number>(durationOfMs(0)).toBe(0);
    expect<number>(durationOfSeconds(0)).toBe(0);
  });

  for (const [name, build] of builders) {
    test(`${name} throws a RangeError naming itself on NaN, ±Infinity and negatives`, async () => {
      await fc.assert(
        fc.property(outOfDomain, (bad) => {
          expect(() => build(bad)).toThrow(RangeError);
          expect(() => build(bad)).toThrow(`${name}: expected a finite number >= 0, got ${bad}`);
        }),
      );
    });
  }

  test("durationOfSeconds throws when the ms value overflows to Infinity", () => {
    expect(() => durationOfSeconds(Number.MAX_VALUE)).toThrow(RangeError);
    expect(() => durationOfSeconds(Number.MAX_VALUE)).toThrow("durationOfMs: expected a finite number >= 0, got Infinity");
  });
});

// ── Arithmetic ───────────────────────────────────────────────────────────────

describe("addDuration", () => {
  test("is exact: the instant moves by exactly the duration", async () => {
    await fc.assert(
      fc.property(exactMs, exactMs, (t, d) => {
        const later = addDuration(epochMsOf(t), durationOfMs(d));
        expect<number>(later - t).toBe(d);
      }),
    );
  });

  test("adding no time is the identity", async () => {
    await fc.assert(
      fc.property(exactMs, (t) => {
        expect<number>(addDuration(epochMsOf(t), durationOfMs(0))).toBe(t);
      }),
    );
  });

  test("is monotone in the duration", async () => {
    await fc.assert(
      fc.property(exactMs, exactMs, exactMs, (t, d1, d2) => {
        const [shorter, longer] = d1 <= d2 ? [d1, d2] : [d2, d1];
        const at = epochMsOf(t);
        expect<number>(addDuration(at, durationOfMs(shorter))).toBeLessThanOrEqual(addDuration(at, durationOfMs(longer)));
      }),
    );
  });

  test("is monotone in the instant", async () => {
    await fc.assert(
      fc.property(exactMs, exactMs, exactMs, (t1, t2, d) => {
        const [earlier, later] = t1 <= t2 ? [t1, t2] : [t2, t1];
        const duration = durationOfMs(d);
        expect<number>(addDuration(epochMsOf(earlier), duration)).toBeLessThanOrEqual(addDuration(epochMsOf(later), duration));
      }),
    );
  });

  test("throws instead of minting an instant that overflowed to Infinity", () => {
    expect(() => addDuration(epochMsOf(Number.MAX_VALUE), durationOfMs(Number.MAX_VALUE))).toThrow(
      "epochMsOf: expected a finite number >= 0, got Infinity",
    );
  });
});

describe("remainingUntil", () => {
  test("remainingUntil(addDuration(t, d), t) = d", async () => {
    await fc.assert(
      fc.property(exactMs, exactMs, (t, d) => {
        const now = epochMsOf(t);
        expect<number>(remainingUntil(addDuration(now, durationOfMs(d)), now)).toBe(d);
      }),
    );
  });

  test("is never negative, for any deadline and any now", async () => {
    await fc.assert(
      fc.property(finiteNonNegative, finiteNonNegative, (deadline, now) => {
        expect<number>(remainingUntil(epochMsOf(deadline), epochMsOf(now))).toBeGreaterThanOrEqual(0);
      }),
    );
  });

  test("is zero once the deadline has passed", async () => {
    await fc.assert(
      fc.property(exactMs, exactMs, (t, d) => {
        const deadline = epochMsOf(t);
        expect<number>(remainingUntil(deadline, addDuration(deadline, durationOfMs(d)))).toBe(0);
      }),
    );
  });

  test("is bounded by the deadline itself", async () => {
    await fc.assert(
      fc.property(exactMs, exactMs, (deadline, now) => {
        expect<number>(remainingUntil(epochMsOf(deadline), epochMsOf(now))).toBeLessThanOrEqual(deadline);
      }),
    );
  });
});
