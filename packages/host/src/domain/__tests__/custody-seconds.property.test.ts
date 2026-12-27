/**
 * Property tests for CustodySeconds' bound against the run TTL: the production
 * owner is domain/delegated-custody.ts (its parsers parseRecordTtlSeconds and
 * parseCustodyMaxSeconds, then custodySecondsOf), exercised from raw seconds
 * through `parseCustodySeconds`, the test-only composition of those three in
 * fixtures/custody-seconds.ts. Both raw inputs are read through their one
 * parsers, so an invalid run TTL (NaN, fractional, zero, negative,
 * non-finite) is refused as record-ttl-invalid and never leaves a max
 * unbounded; the default min(604800, run TTL) has one owner, custodySecondsOf,
 * so the raw and parsed paths agree on it.
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  custodySecondsOf,
  parseCustodyMaxSeconds,
  parseRecordTtlSeconds,
} from "../delegated-custody.js";
import { parseCustodySeconds } from "./fixtures/custody-seconds.js";
import { unwrap } from "./fixtures.js";

const DEFAULT_CUSTODY_MAX_SEC = 604_800;

/** Every number that is not whole seconds > 0: zero, negative, fractional, non-finite. */
const notWholePositive = fc.oneof(
  fc.integer({ min: -10 * DEFAULT_CUSTODY_MAX_SEC, max: 0 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0),
);
const rawMax = fc.option(fc.oneof(fc.integer({ min: 1, max: 10 * DEFAULT_CUSTODY_MAX_SEC }), notWholePositive), { nil: undefined });

describe("parseCustodySeconds — the run TTL is parsed, never trusted", () => {
  test("a run TTL that is not whole seconds > 0 is refused record-ttl-invalid, whatever the max", async () => {
    await fc.assert(
      fc.property(rawMax, notWholePositive, (raw, runTtlSec) => {
        expect(parseCustodySeconds(raw, runTtlSec)).toEqual({ ok: false, error: { kind: "record-ttl-invalid", ttlSec: runTtlSec } });
      }),
    );
  });

  test("a NaN or fractional run TTL never admits an unbounded max", () => {
    for (const runTtlSec of [Number.NaN, 3600.5, Number.POSITIVE_INFINITY]) {
      expect(parseCustodySeconds(10 * DEFAULT_CUSTODY_MAX_SEC, runTtlSec).ok).toBe(false);
      expect(parseCustodySeconds(undefined, runTtlSec).ok).toBe(false);
    }
  });

  test("over a valid run TTL it is parseRecordTtlSeconds, parseCustodyMaxSeconds, then custodySecondsOf", async () => {
    await fc.assert(
      fc.property(rawMax, fc.integer({ min: 1, max: 4 * DEFAULT_CUSTODY_MAX_SEC }), (raw, runTtlSec) => {
        const runTtl = unwrap(parseRecordTtlSeconds(runTtlSec));
        const max = raw === undefined ? undefined : parseCustodyMaxSeconds(raw);
        const composed = max === undefined ? custodySecondsOf(undefined, runTtl) : max.ok ? custodySecondsOf(max.value, runTtl) : max;
        expect(parseCustodySeconds(raw, runTtlSec)).toEqual(composed);
      }),
    );
  });

  test("the unset default is min(604800, run TTL) on both entry points, and always within the run TTL", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 * DEFAULT_CUSTODY_MAX_SEC }), (runTtlSec) => {
        const fromRaw = unwrap(parseCustodySeconds(undefined, runTtlSec));
        const fromParsed = unwrap(custodySecondsOf(undefined, unwrap(parseRecordTtlSeconds(runTtlSec))));
        expect<number>(fromRaw).toBe(Math.min(DEFAULT_CUSTODY_MAX_SEC, runTtlSec));
        expect(fromParsed).toBe(fromRaw);
        expect(fromRaw <= runTtlSec).toBe(true);
      }),
    );
  });
});
