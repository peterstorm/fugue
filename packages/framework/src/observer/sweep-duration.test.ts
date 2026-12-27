import { describe, test, expect } from "bun:test";
import * as fc from "fast-check";
import { requireBufferLifetime, requireSweepInterval } from "./sweep-duration.js";

describe("requireBufferLifetime", () => {
  test("accepts every positive finite duration unchanged", async () => {
    await fc.assert(
      fc.property(fc.double({ min: Number.MIN_VALUE, noNaN: true, noDefaultInfinity: true }), (ms) => {
        expect<number>(requireBufferLifetime("Owner", ms)).toBe(ms);
      }),
    );
  });

  test("refuses NaN, ±Infinity, negatives and 0, naming the owner and the positive rule", () => {
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0]) {
      expect(() => requireBufferLifetime("Owner", ms)).toThrow(
        new RangeError(`Owner ttlMs must be a positive finite number of ms; got ${String(ms)}`),
      );
    }
  });
});

describe("requireSweepInterval", () => {
  test("accepts 0 (no timer) and every positive finite interval unchanged", async () => {
    expect<number>(requireSweepInterval("Owner", 0)).toBe(0);
    await fc.assert(
      fc.property(fc.double({ min: 0, noNaN: true, noDefaultInfinity: true }), (ms) => {
        expect<number>(requireSweepInterval("Owner", ms)).toBe(ms);
      }),
    );
  });

  test("refuses NaN, ±Infinity and negatives, naming the owner and the non-negative rule", () => {
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
      expect(() => requireSweepInterval("Owner", ms)).toThrow(
        new RangeError(`Owner sweepIntervalMs must be a non-negative finite number of ms; got ${String(ms)}`),
      );
    }
  });
});
