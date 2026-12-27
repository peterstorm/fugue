/**
 * Property tests for `evaluatePredicate` with confidence gating.
 *
 * Validates:
 * - minConfidence gating: null confidence or below-min → outcome: "below-min-confidence"
 * - check exceptions → outcome: "threw" with message
 * - predicateLabel always preserved in output
 * - when check returns true/false → outcome reflects it
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { decideRoute, evaluatePredicate } from "../dag-runtime/routing.js";
import { nodeId } from "../types/ids.js";
import type { EdgeDef } from "../types/dag.js";
import { confidence } from "../types/confidence.js";
import type { Confidence, ConfidenceBucket, ConfidenceSource } from "../types/confidence.js";

const arbBucket = fc.constantFrom<ConfidenceBucket>("high", "medium", "low", "unknown");
const arbSource = fc.constantFrom<ConfidenceSource>(
  "self-reported-bucket",
  "self-reported-numeric",
  "logprob",
  "classifier-probability",
  "ensemble-agreement",
  "heuristic",
);
const arbConfidence: fc.Arbitrary<Confidence> = fc.record({
  bucket: arbBucket,
  source: arbSource,
  raw: fc.double({ min: 0, max: 1, noNaN: true }),
}).map(({ bucket, source, raw }) => {
  // logprob and self-reported-numeric require a numeric raw value
  if (source === "logprob" || source === "self-reported-numeric") {
    return confidence(bucket, source, raw);
  }
  return confidence(bucket, source, raw);
});
const arbConfidenceOrNull = fc.option(arbConfidence, { nil: null });

describe("evaluatePredicate — property tests", () => {
  it("predicateLabel is always preserved in output", async () => {
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        arbConfidenceOrNull,
        fc.anything(),
        (label, confidence, output) => {
          const result = evaluatePredicate(
            { label, version: 1, check: () => true },
            output,
            confidence,
          );
          return result.predicateLabel === label && result.predicateVersion === 1;
        },
      ),
    );
  });

  it("null confidence with minConfidence set → outcome: below-min-confidence", async () => {
    await fc.assert(
      fc.property(arbBucket, (minBucket) => {
        const result = evaluatePredicate(
          { label: "test", version: 1, check: () => true, minConfidence: minBucket },
          "anything",
          null,
        );
        return result.outcome === "below-min-confidence";
      }),
    );
  });

  it("confidence below minConfidence → outcome: below-min-confidence", () => {
    // low is below medium and high; unknown is below everything
    const result1 = evaluatePredicate(
      { label: "test", version: 1, check: () => true, minConfidence: "high" },
      "val",
      confidence("low", "heuristic"),
    );
    expect(result1.outcome).toBe("below-min-confidence");

    const result2 = evaluatePredicate(
      { label: "test", version: 1, check: () => true, minConfidence: "medium" },
      "val",
      confidence("unknown", "heuristic"),
    );
    expect(result2.outcome).toBe("below-min-confidence");
  });

  it("confidence meets minConfidence → check is called and outcome reflects it", async () => {
    await fc.assert(
      fc.property(fc.boolean(), (checkResult) => {
        const result = evaluatePredicate(
          { label: "test", version: 1, check: () => checkResult, minConfidence: "low" },
          "val",
          confidence("high", "heuristic"),
        );
        return result.outcome === (checkResult ? "matched" : "not-matched");
      }),
    );
  });

  it("check that throws → outcome: threw with message", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }), (errorMsg) => {
        const result = evaluatePredicate(
          {
            label: "boom",
            version: 1,
            check: () => {
              throw new Error(errorMsg);
            },
          },
          "val",
          null,
        );
        return (
          result.outcome === "threw" &&
          result.message === errorMsg
        );
      }),
    );
  });

  it("a check throwing an unprintable value still answers threw, never escapes", () => {
    const unprintable: unknown[] = [
      Object.create(null),
      { toString: () => { throw new Error("toString exploded"); } },
      Object.defineProperty(new Error("x"), "message", { get: () => { throw new Error("getter exploded"); } }),
    ];
    for (const thrown of unprintable) {
      const result = evaluatePredicate({ label: "boom", version: 1, check: () => { throw thrown; } }, "val", null);
      expect(result.outcome).toBe("threw");
      if (result.outcome === "threw") expect(typeof result.message).toBe("string");
    }
  });

  it("decideRoute turns an unprintable throw into predicate-malformed with a non-empty message, never an escape", () => {
    const router = nodeId("router");
    const edges: readonly EdgeDef[] = [
      {
        from: router,
        to: nodeId("guarded"),
        kind: "conditional",
        when: { label: "boom", version: 1, check: () => { throw Object.create(null); } },
      },
      { from: router, to: nodeId("fallback"), kind: "default" },
    ];
    const decision = decideRoute(router, "val", edges);
    expect(decision.kind).toBe("predicate-malformed");
    if (decision.kind === "predicate-malformed") {
      expect(decision.message.startsWith("Predicate 'boom' threw an exception: ")).toBe(true);
      expect(decision.message.length).toBeGreaterThan("Predicate 'boom' threw an exception: ".length);
    }
  });

  it("no minConfidence → check always runs regardless of confidence", async () => {
    await fc.assert(
      fc.property(arbConfidenceOrNull, (confidence) => {
        let called = false;
        evaluatePredicate(
          {
            label: "check-runs",
            version: 1,
            check: () => {
              called = true;
              return true;
            },
          },
          "val",
          confidence,
        );
        return called;
      }),
    );
  });

  it("evaluatedConfidence is always the passed-in confidence", async () => {
    await fc.assert(
      fc.property(arbConfidenceOrNull, (confidence) => {
        const result = evaluatePredicate(
          { label: "test", version: 1, check: () => true },
          "val",
          confidence,
        );
        return result.evaluatedConfidence === confidence;
      }),
    );
  });
});
