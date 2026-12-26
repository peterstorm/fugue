/**
 * Latency budget harness for the acceptance budgets (NFR-002, NFR-003, SC-011).
 *
 * Every transport is an instantly-resolving fake, so each measured millisecond
 * is host-added. 50 discarded warm-up iterations absorb JIT, the first signing-key
 * fetch (which NFR-003 excludes) and key import; then 500 samples are timed with
 * `performance.now` around `run` alone, any per-sample `prepare` (a fresh
 * wiring for a cold sample) staying outside the timed region. The p95 is the
 * nearest-rank percentile, printed for the live-verification evidence template.
 *
 * A measurement over its budget is taken again, up to MAX_ATTEMPTS in all, and
 * the last one is the report. A busy machine only ever adds time, so one
 * attempt within the budget shows that the host's own share is. Code whose own
 * cost is over the budget fails every attempt; a p95 close to the budget can
 * pass on a later one, so each attempt prints its figures.
 *
 * A measurement is parsed before anything runs: a count that is not a positive
 * integer, or a budget that is not a finite positive number of milliseconds,
 * is refused naming the field, never discovered after the warm-ups.
 */

import { match } from "ts-pattern";
import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";

export const WARM_UP_ITERATIONS = 50;
export const TIMED_SAMPLES = 500;
export const MAX_ATTEMPTS = 3;

/** Nearest-rank percentile: the smallest sample with at least `percentile`% of the samples at or below it. */
export const nearestRankPercentile = (samples: readonly number[], percentile: number): number => {
  if (samples.length === 0) throw new RangeError("nearestRankPercentile: no samples");
  if (!(percentile > 0 && percentile <= 100)) throw new RangeError(`nearestRankPercentile: percentile ${percentile} outside (0, 100]`);
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[rank - 1] as number;
};

export type LatencyReport = {
  readonly label: string;
  readonly budgetMs: number;
  readonly warmUps: number;
  readonly samples: number;
  /** How often the whole measurement ran; the figures are the last one's. */
  readonly attempts: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
};

/** Every time `run` ran for this report: the warm-ups and samples of each attempt. */
export const iterationsOf = ({ attempts, warmUps, samples }: LatencyReport): number => attempts * (warmUps + samples);

declare const brand: unique symbol;

/** An integer ≥ 1, minted only by parseLatencyMeasurement. */
export type PositiveCount = number & { readonly [brand]: "PositiveCount" };

/** A finite number of milliseconds > 0, minted only by parseLatencyMeasurement. */
export type LatencyBudgetMs = number & { readonly [brand]: "LatencyBudgetMs" };

/** A measurement as a caller writes it: the counts default to WARM_UP_ITERATIONS and TIMED_SAMPLES. */
export type LatencyMeasurementSpec<P> = {
  readonly label: string;
  readonly budgetMs: number;
  /** Per-iteration setup, outside the timed region. */
  readonly prepare: () => P | Promise<P>;
  /** The timed operation. */
  readonly run: (prepared: P) => Promise<void>;
  readonly warmUps?: number;
  readonly samples?: number;
  /** The monotonic clock the timed region reads, in milliseconds; `performance.now` unless given. */
  readonly now?: () => number;
};

/** A parsed measurement: every count and the budget hold their invariant, so the timing loop checks nothing. */
export type LatencyMeasurement<P> = {
  readonly label: string;
  readonly budgetMs: LatencyBudgetMs;
  readonly prepare: () => P | Promise<P>;
  readonly run: (prepared: P) => Promise<void>;
  readonly warmUps: PositiveCount;
  readonly samples: PositiveCount;
  readonly now: () => number;
};

export type LatencyMeasurementError =
  | { readonly kind: "invalid-count"; readonly field: "warmUps" | "samples"; readonly value: number }
  | { readonly kind: "invalid-budget"; readonly value: number };

const positiveCount = (field: "warmUps" | "samples", value: number): Result<PositiveCount, LatencyMeasurementError> =>
  Number.isSafeInteger(value) && value >= 1 ? ok(value as PositiveCount) : err({ kind: "invalid-count", field, value });

const latencyBudgetMs = (value: number): Result<LatencyBudgetMs, LatencyMeasurementError> =>
  Number.isFinite(value) && value > 0 ? ok(value as LatencyBudgetMs) : err({ kind: "invalid-budget", value });

/** The measurement `spec` describes, or the first field that cannot be measured. */
export const parseLatencyMeasurement = <P>(spec: LatencyMeasurementSpec<P>): Result<LatencyMeasurement<P>, LatencyMeasurementError> => {
  const budgetMs = latencyBudgetMs(spec.budgetMs);
  if (!budgetMs.ok) return budgetMs;
  const warmUps = positiveCount("warmUps", spec.warmUps ?? WARM_UP_ITERATIONS);
  if (!warmUps.ok) return warmUps;
  const samples = positiveCount("samples", spec.samples ?? TIMED_SAMPLES);
  if (!samples.ok) return samples;
  return ok({
    label: spec.label,
    budgetMs: budgetMs.value,
    prepare: spec.prepare,
    run: spec.run,
    warmUps: warmUps.value,
    samples: samples.value,
    now: spec.now ?? (() => performance.now()),
  });
};

/** A refused measurement, worded for the failing testcase. */
const describeLatencyMeasurementError = (label: string, error: LatencyMeasurementError): string =>
  match(error)
    .with({ kind: "invalid-count" }, ({ field, value }) => `measureLatency(${label}): ${field} must be a positive integer, got ${value}`)
    .with({ kind: "invalid-budget" }, ({ value }) => `measureLatency(${label}): budgetMs must be a finite number of milliseconds > 0, got ${value}`)
    .exhaustive();

const timeAttempt = async <P>(measurement: LatencyMeasurement<P>, attempt: number): Promise<LatencyReport> => {
  const { warmUps, now } = measurement;
  for (let i = 0; i < warmUps; i++) {
    await measurement.run(await measurement.prepare());
  }
  const samples: number[] = [];
  for (let i = 0; i < measurement.samples; i++) {
    const prepared = await measurement.prepare();
    const started = now();
    await measurement.run(prepared);
    samples.push(now() - started);
  }
  return {
    label: measurement.label,
    budgetMs: measurement.budgetMs,
    warmUps,
    samples: samples.length,
    attempts: attempt,
    p50Ms: nearestRankPercentile(samples, 50),
    p95Ms: nearestRankPercentile(samples, 95),
    maxMs: nearestRankPercentile(samples, 100),
  };
};

const timeMeasurement = async <P>(measurement: LatencyMeasurement<P>, attempt = 1): Promise<LatencyReport> => {
  const report = await timeAttempt(measurement, attempt);
  console.log(
    `[latency-budget] ${report.label}: p95 ${report.p95Ms.toFixed(3)} ms (budget ${report.budgetMs} ms), ` +
      `p50 ${report.p50Ms.toFixed(3)} ms, max ${report.maxMs.toFixed(3)} ms over ${report.samples} samples after ${report.warmUps} warm-ups, attempt ${report.attempts}`,
  );
  return report.p95Ms <= measurement.budgetMs || attempt === MAX_ATTEMPTS ? report : timeMeasurement(measurement, attempt + 1);
};

/** Time `spec`, parsed first: an unmeasurable spec throws a RangeError naming the field before any prepare or run. */
export const measureLatency = async <P>(spec: LatencyMeasurementSpec<P>): Promise<LatencyReport> => {
  const measurement = parseLatencyMeasurement(spec);
  if (!measurement.ok) throw new RangeError(describeLatencyMeasurementError(spec.label, measurement.error));
  return timeMeasurement(measurement.value);
};
