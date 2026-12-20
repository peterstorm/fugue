/**
 * Bucketing helpers for converting numeric signals into confidence buckets,
 * for use in a node's `confidence.extract`. Thresholds are overridable per node.
 */

import type { ConfidenceBucket } from "../types/confidence.js";

/**
 * Convert a probability [0, 1] into a confidence bucket. Intended for
 * `classifier-probability` and `self-reported-numeric` sources.
 */
export const bucketFromProbability = (
  p: number,
  thresholds: { high: number; medium: number } = { high: 0.85, medium: 0.6 },
): ConfidenceBucket => {
  if (p < 0 || p > 1) {
    throw new RangeError(`bucketFromProbability: p must be in [0, 1], got ${p}`);
  }
  if (p >= thresholds.high) return "high";
  if (p >= thresholds.medium) return "medium";
  return "low";
};

/** Convert ensemble agreement (k out of n samples agreed) into a confidence bucket. */
export const bucketFromEnsemble = (
  agreed: number,
  total: number,
  thresholds: { high: number; medium: number } = { high: 0.9, medium: 0.6 },
): ConfidenceBucket => {
  if (total === 0) return "unknown";
  return bucketFromProbability(agreed / total, thresholds);
};
