/**
 * Property tests for the custody max's one parse (delegated-custody.ts,
 * FR-017): DELEGATED_CUSTODY_MAX_SEC is parsed once, by config, into a
 * CustodyMaxSeconds (whole seconds > 0), and HITL_RUN_TTL_SEC into a
 * RecordTtlSeconds, so the leg planner resolves the custody max with a total
 * function that can only refuse a max above the run TTL.
 *
 * - parseCustodyMaxSeconds admits exactly the whole, finite seconds > 0, unchanged
 * - custodySecondsOf: the max (or min(604800, run TTL) when unset) when it is at
 *   most the run TTL, else custody-max-exceeds-run-ttl naming both
 * - parseCustodySeconds agrees with the two composed, over every raw input
 * - the parsed config carries both brands into planAuthorityLegs, which then
 *   never refuses the max as invalid: an invalid max cannot reach it, by type
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Result } from "@fuguejs/framework";
import { planAuthorityLegs } from "../authority-legs.js";
import { parseHostConfig, type HostConfig } from "../config.js";
import {
  custodySecondsOf,
  parseCustodyMaxSeconds,
  parseCustodySeconds,
  parseRecordTtlSeconds,
  type CustodyMaxSeconds,
  type RecordTtlSeconds,
} from "../delegated-custody.js";

const DEFAULT_CUSTODY_MAX_SEC = 604_800;

const unwrap = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(`expected Ok, got ${JSON.stringify(r.error)}`);
  return r.value;
};

// ── Arbitraries: valid values come through the production parsers ────────────

const wholePositive = fc.integer({ min: 1, max: 10 * DEFAULT_CUSTODY_MAX_SEC });
/** Every number that is not whole seconds > 0: zero, negative, fractional, non-finite. */
const notWholePositive = fc.oneof(
  fc.integer({ min: -10 * DEFAULT_CUSTODY_MAX_SEC, max: 0 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0),
);
const maxArb: fc.Arbitrary<CustodyMaxSeconds | undefined> = fc.option(
  wholePositive.map((s) => unwrap(parseCustodyMaxSeconds(s))),
  { nil: undefined },
);
const runTtlArb: fc.Arbitrary<RecordTtlSeconds> = fc.integer({ min: 60, max: 4 * DEFAULT_CUSTODY_MAX_SEC }).map((s) => unwrap(parseRecordTtlSeconds(s)));

describe("parseCustodyMaxSeconds", () => {
  test("admits exactly the whole seconds > 0, unchanged", () => {
    fc.assert(
      fc.property(wholePositive, (s) => {
        expect<number>(unwrap(parseCustodyMaxSeconds(s))).toBe(s);
      }),
    );
  });

  test("zero, negative, fractional or non-finite → custody-max-invalid naming the value", () => {
    fc.assert(
      fc.property(notWholePositive, (s) => {
        expect(parseCustodyMaxSeconds(s)).toEqual({ ok: false, error: { kind: "custody-max-invalid", maxSec: s } });
      }),
    );
  });
});

describe("custodySecondsOf", () => {
  test("the max, or min(604800, run TTL) when unset, when it is at most the run TTL; else custody-max-exceeds-run-ttl naming both", () => {
    fc.assert(
      fc.property(maxArb, runTtlArb, (max, runTtl) => {
        const resolved = custodySecondsOf(max, runTtl);
        const maxSec: number = max ?? Math.min(DEFAULT_CUSTODY_MAX_SEC, runTtl);
        if (maxSec <= runTtl) {
          expect<number>(unwrap(resolved)).toBe(maxSec);
        } else {
          expect(resolved).toEqual({ ok: false, error: { kind: "custody-max-exceeds-run-ttl", maxSec, runTtlSec: runTtl } });
        }
      }),
    );
  });

  test("an unset max never exceeds the run TTL, and a resolved max is whole seconds > 0", () => {
    fc.assert(
      fc.property(runTtlArb, maxArb, (runTtl, max) => {
        expect(custodySecondsOf(undefined, runTtl).ok).toBe(true);
        const resolved = custodySecondsOf(max, runTtl);
        if (resolved.ok) {
          expect(Number.isInteger(resolved.value) && resolved.value > 0 && resolved.value <= runTtl).toBe(true);
        }
      }),
    );
  });

  test("parseCustodySeconds is parseCustodyMaxSeconds then custodySecondsOf, for every raw max", () => {
    fc.assert(
      fc.property(fc.option(fc.oneof(wholePositive, notWholePositive), { nil: undefined }), runTtlArb, (raw, runTtl) => {
        const parsedMax = raw === undefined ? undefined : parseCustodyMaxSeconds(raw);
        const composed = parsedMax === undefined ? custodySecondsOf(undefined, runTtl) : parsedMax.ok ? custodySecondsOf(parsedMax.value, runTtl) : parsedMax;
        expect(parseCustodySeconds(raw, runTtl)).toEqual(composed);
      }),
    );
  });
});

describe("config carries both brands into the leg planner", () => {
  const ENV: Readonly<Record<string, string>> = {
    DAGS_REPO_URL: "https://example.com/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "0123456789abcdef-admin-token",
    ANTHROPIC_API_KEY: "sk-ant-test",
  };
  const configOf = (env: Readonly<Record<string, string>>): HostConfig => unwrap(parseHostConfig({ ...ENV, ...env }));

  test("DELEGATED_CUSTODY_MAX_SEC and HITL_RUN_TTL_SEC parse into whole seconds > 0, or fail boot naming the key", () => {
    fc.assert(
      fc.property(wholePositive, fc.integer({ min: 60, max: 4 * DEFAULT_CUSTODY_MAX_SEC }), (max, ttl) => {
        const config = configOf({ DELEGATED_CUSTODY_MAX_SEC: String(max), HITL_RUN_TTL_SEC: String(ttl) });
        expect<number | undefined>(config.DELEGATED_CUSTODY_MAX_SEC).toBe(max);
        expect<number>(config.HITL_RUN_TTL_SEC).toBe(ttl);
      }),
    );
    for (const raw of ["0", "-1", "1.5", "abc"]) {
      const parsed = parseHostConfig({ ...ENV, DELEGATED_CUSTODY_MAX_SEC: raw });
      if (parsed.ok) throw new Error(`expected DELEGATED_CUSTODY_MAX_SEC=${raw} to fail boot`);
      expect(JSON.stringify(parsed.error)).toContain("DELEGATED_CUSTODY_MAX_SEC");
    }
  });

  test("a LegConfig cannot carry an unparsed custody max or run TTL: the planner's only custody fault is the run-TTL bound", () => {
    const config = configOf({});
    const typeOnly = (): void => {
      // @ts-expect-error a bare number is no CustodyMaxSeconds: only parseCustodyMaxSeconds (via config) builds one
      planAuthorityLegs({ ...config, DELEGATED_CUSTODY_MAX_SEC: 0 }, undefined);
      // @ts-expect-error a bare number is no RecordTtlSeconds: only parseRecordTtlSeconds (via config) builds one
      planAuthorityLegs({ ...config, HITL_RUN_TTL_SEC: 0.5 }, undefined);
    };
    expect(typeof typeOnly).toBe("function");
  });
});
