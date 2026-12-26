/**
 * Self-test of the latency budget harness the acceptance budgets (AS-036,
 * NFR-002, NFR-003) are measured with.
 */

import { describe, expect, test, spyOn } from "bun:test";
import { TIMED_SAMPLES, WARM_UP_ITERATIONS, iterationsOf, measureLatency, nearestRankPercentile, parseLatencyMeasurement } from "./latency-budget.js";
import { unwrap } from "./parse.js";

const oneTo = (n: number): readonly number[] => Array.from({ length: n }, (_, i) => i + 1);

describe("nearestRankPercentile", () => {
  test("the p95 of 1..100 is 95", () => {
    expect(nearestRankPercentile(oneTo(100), 95)).toBe(95);
  });

  test("ignores input order", () => {
    expect(nearestRankPercentile([...oneTo(100)].reverse(), 95)).toBe(95);
  });

  test("is the smallest sample with at least the percentile at or below it", () => {
    expect(nearestRankPercentile(oneTo(10), 95)).toBe(10);
    expect(nearestRankPercentile(oneTo(10), 50)).toBe(5);
    expect(nearestRankPercentile(oneTo(100), 100)).toBe(100);
    expect(nearestRankPercentile([7], 95)).toBe(7);
  });

  test("throws on empty input", () => {
    expect(() => nearestRankPercentile([], 95)).toThrow(RangeError);
  });

  test("throws on a percentile outside (0, 100]", () => {
    expect(() => nearestRankPercentile(oneTo(10), 0)).toThrow(RangeError);
    expect(() => nearestRankPercentile(oneTo(10), 101)).toThrow(RangeError);
  });
});

const noop = async (): Promise<void> => undefined;

describe("parseLatencyMeasurement", () => {
  const spec = { label: "parse", budgetMs: 50, prepare: () => undefined, run: noop };

  test("defaults the counts to 50 warm-ups and 500 samples, and keeps a valid budget", () => {
    const parsed = unwrap(parseLatencyMeasurement(spec), "valid spec");
    expect(parsed).toMatchObject({ label: "parse", budgetMs: 50, warmUps: WARM_UP_ITERATIONS, samples: TIMED_SAMPLES });
    expect(unwrap(parseLatencyMeasurement({ ...spec, budgetMs: 0.5, warmUps: 1, samples: 1 }), "smallest valid")).toMatchObject({
      budgetMs: 0.5,
      warmUps: 1,
      samples: 1,
    });
  });

  test("refuses a count that is not a positive integer, naming the field", () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseLatencyMeasurement({ ...spec, samples: value })).toEqual({ ok: false, error: { kind: "invalid-count", field: "samples", value } });
      expect(parseLatencyMeasurement({ ...spec, warmUps: value })).toEqual({ ok: false, error: { kind: "invalid-count", field: "warmUps", value } });
    }
  });

  test("refuses a budget that is not a finite positive number of milliseconds", () => {
    for (const value of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseLatencyMeasurement({ ...spec, budgetMs: value })).toEqual({ ok: false, error: { kind: "invalid-budget", value } });
    }
  });
});

describe("measureLatency", () => {
  test("refuses an unmeasurable spec with a RangeError naming the field, before any prepare or run", async () => {
    let calls = 0;
    const counted = { prepare: () => (calls += 1), run: async () => void (calls += 1) };
    await expect(measureLatency({ label: "zero", budgetMs: 50, ...counted, warmUps: 3, samples: 0 })).rejects.toThrow(
      new RangeError("measureLatency(zero): samples must be a positive integer, got 0"),
    );
    await expect(measureLatency({ label: "fraction", budgetMs: 50, ...counted, warmUps: 2.5 })).rejects.toThrow(
      new RangeError("measureLatency(fraction): warmUps must be a positive integer, got 2.5"),
    );
    await expect(measureLatency({ label: "budget", budgetMs: Number.NaN, ...counted })).rejects.toThrow(
      new RangeError("measureLatency(budget): budgetMs must be a finite number of milliseconds > 0, got NaN"),
    );
    expect(calls).toBe(0);
  });

  test("times run alone: a clock that advances during prepare and the warm-ups shows in no sample, and the percentiles come from the timed samples", async () => {
    const warmUps = 3;
    let clockMs = 0;
    let iteration = 0;
    const report = await measureLatency({
      label: "fake clock",
      budgetMs: 50,
      now: () => clockMs,
      // Each prepare costs 1000ms: a sample that included it would be at least that long.
      prepare: () => {
        clockMs += 1_000;
        iteration += 1;
        return iteration;
      },
      // Each warm-up run costs 500ms; the n-th timed run costs n ms.
      run: async (i) => {
        clockMs += i <= warmUps ? 500 : i - warmUps;
      },
      warmUps,
      samples: 20,
    });
    expect(iteration).toBe(warmUps + 20);
    expect(report).toEqual({ label: "fake clock", budgetMs: 50, warmUps, samples: 20, attempts: 1, p50Ms: 10, p95Ms: 19, maxMs: 20 });
  });

  /** Each attempt's one sample costs what `costs` says, in order. */
  const attemptsCosting = async (...costs: readonly number[]) => {
    let clockMs = 0;
    let ran = 0;
    const report = await measureLatency({
      label: "attempts", budgetMs: 10, warmUps: 1, samples: 1, now: () => clockMs, prepare: () => undefined,
      run: async () => { clockMs += costs[Math.floor(ran / 2)] ?? 0; ran += 1; },
    });
    return { attempts: report.attempts, p95Ms: report.p95Ms, ran, iterations: iterationsOf(report) };
  };

  test("measures again while over budget, and reports the first attempt within it", async () => {
    expect(await attemptsCosting(10, 1)).toEqual({ attempts: 1, p95Ms: 10, ran: 2, iterations: 2 });
    expect(await attemptsCosting(90, 4, 1)).toEqual({ attempts: 2, p95Ms: 4, ran: 4, iterations: 4 });
  });

  test("prints the figures of every attempt, the discarded ones too", async () => {
    const print = spyOn(console, "log").mockImplementation(() => {});
    try {
      await attemptsCosting(90, 4);
      expect(print.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringMatching(/p95 90\.000 ms .*attempt 1$/),
        expect.stringMatching(/p95 4\.000 ms .*attempt 2$/),
      ]);
    } finally {
      print.mockRestore();
    }
  });

  test("code that is slow every time is reported over budget after three attempts", async () => {
    expect(await attemptsCosting(11, 12, 13, 1)).toEqual({ attempts: 3, p95Ms: 13, ran: 6, iterations: 6 });
  });

  test("on the real clock, runs each warm-up and each sample once, each over its own prepare", async () => {
    let prepared = 0;
    let ran = 0;
    const report = await measureLatency({
      label: "self-test",
      budgetMs: 50,
      prepare: () => {
        prepared += 1;
        return prepared;
      },
      run: async () => {
        ran += 1;
      },
      warmUps: 3,
      samples: 20,
    });
    expect(prepared).toBe(23);
    expect(ran).toBe(23);
    expect(report).toMatchObject({ label: "self-test", budgetMs: 50, warmUps: 3, samples: 20 });
    expect(report.p50Ms).toBeLessThanOrEqual(report.p95Ms);
    expect(report.p95Ms).toBeLessThanOrEqual(report.maxMs);
  });

  test("defaults to 50 warm-ups and 500 timed samples", async () => {
    let ran = 0;
    const report = await measureLatency({
      label: "self-test defaults",
      budgetMs: 50,
      prepare: () => undefined,
      run: async () => {
        ran += 1;
      },
    });
    expect(WARM_UP_ITERATIONS).toBe(50);
    expect(TIMED_SAMPLES).toBe(500);
    expect(report.warmUps).toBe(WARM_UP_ITERATIONS);
    expect(report.samples).toBe(TIMED_SAMPLES);
    expect(ran).toBe(WARM_UP_ITERATIONS + TIMED_SAMPLES);
  });
});
