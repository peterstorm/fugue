/**
 * Bucketed confidence types for state-transition observability.
 *
 * The currency is a semantic bucket with declared provenance, not a raw
 * probability: LLM numeric self-confidence is miscalibrated (Tian et al.,
 * NeurIPS 2023). Predicates gate on bucket ordering; raw values are kept for
 * forensics only.
 *
 * @see docs/adr/0027-confidence-calibration-workflow.md
 */

import { type Result, ok, err } from "./result.js";

export type ConfidenceBucket = "high" | "medium" | "low" | "unknown";

export type ConfidenceSource =
  | "self-reported-bucket"      // LLM picked from {high, medium, low}
  | "self-reported-numeric"     // LLM emitted a number — least trusted, requires explicit bucketing
  | "logprob"                   // token-level softmax over closed-domain answer
  | "classifier-probability"    // dedicated calibrated classifier
  | "ensemble-agreement"        // N/M samples agreed
  | "heuristic";                // deterministic rule

declare const __confidenceBrand: unique symbol;

export type Confidence = {
  readonly bucket: ConfidenceBucket;
  readonly source: ConfidenceSource;
  /** Original value, forensics only — never compared by framework. */
  readonly raw?: number | string;
} & { readonly [__confidenceBrand]: void };

/** Smart constructor — the only sanctioned way to create a Confidence value. */
export function confidence(
  bucket: ConfidenceBucket,
  source: "self-reported-numeric" | "logprob",
  raw: number,
): Confidence;
export function confidence(
  bucket: ConfidenceBucket,
  source: ConfidenceSource,
  raw: number | string,
): Confidence;
export function confidence(
  bucket: ConfidenceBucket,
  source: ConfidenceSource,
  raw?: number | string,
): Confidence;
export function confidence(
  bucket: ConfidenceBucket,
  source: ConfidenceSource,
  raw?: number | string,
): Confidence {
  if (source === "self-reported-numeric" && typeof raw === "number" && (raw < 0 || raw > 1)) {
    throw new RangeError(
      `confidence raw value for "self-reported-numeric" must be in [0, 1], got ${raw}`,
    );
  }
  if (source === "logprob" && (raw === undefined || typeof raw !== "number")) {
    throw new TypeError(
      `confidence source "logprob" requires a numeric raw value, got ${raw === undefined ? "undefined" : typeof raw}`,
    );
  }
  return ({ bucket, source, ...(raw !== undefined ? { raw } : {}) }) as Confidence;
}


const CONFIDENCE_SOURCES: readonly ConfidenceSource[] = [
  "self-reported-bucket",
  "self-reported-numeric",
  "logprob",
  "classifier-probability",
  "ensemble-agreement",
  "heuristic",
];

/** Result-returning `confidence`, for parse boundaries. */
export const tryConfidence = (
  bucket: string,
  source: string,
  raw?: number | string,
): Result<Confidence, string> => {
  if (!(bucket in CONFIDENCE_ORDER)) {
    return err(`unknown confidence bucket '${bucket}'`);
  }
  if (!(CONFIDENCE_SOURCES as readonly string[]).includes(source)) {
    return err(`unknown confidence source '${source}'`);
  }
  if (source === "self-reported-numeric" && typeof raw === "number" && (raw < 0 || raw > 1)) {
    return err(`confidence raw value for "self-reported-numeric" must be in [0, 1], got ${raw}`);
  }
  if (source === "logprob" && (raw === undefined || typeof raw !== "number")) {
    return err(`confidence source "logprob" requires a numeric raw value`);
  }
  return ok({
    bucket: bucket as ConfidenceBucket,
    source: source as ConfidenceSource,
    ...(raw !== undefined ? { raw } : {}),
  } as Confidence);
};

/** Total ordering for predicate gating. Higher is more confident. */
export const CONFIDENCE_ORDER: Readonly<Record<ConfidenceBucket, number>> = {
  high: 3,
  medium: 2,
  low: 1,
  unknown: 0,
};

/** True when `actual` meets or exceeds `required`. */

export const meetsConfidence = (
  actual: ConfidenceBucket,
  required: ConfidenceBucket,
): boolean => CONFIDENCE_ORDER[actual] >= CONFIDENCE_ORDER[required];
