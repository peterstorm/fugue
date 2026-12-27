/**
 * Properties of the `ratio` persistence policy (observer/policy.ts). The trace
 * tail-sampler and the `BufferedObserver` evaluate one shared policy
 * separately for the same run; `ratio` must give them the same answer, or a
 * run's spans and its domain events are kept and dropped independently
 * (FR-021, SC-010).
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { ratio, runSamplePoint } from "../observer/policy.js";
import type { RunSummary } from "../observer/run-summary.js";

const summary = (runId: string, overrides: Partial<RunSummary> = {}): RunSummary => ({
  runId,
  status: "ok",
  totalDuration: 0,
  nodeCount: 0,
  retryCount: 0,
  freshnessViolationCount: 0,
  humanInterventionCount: 0,
  routeDecisionCount: 0,
  ...overrides,
});

const share = fc.double({ min: 0, max: 1, noNaN: true });

describe("ratio — one decision per run", () => {
  it("two evaluations for one run agree, whatever else the summaries carry", async () => {
    await fc.assert(
      fc.property(fc.string(), share, fc.nat(), fc.nat(), (runId, p, nodesA, nodesB) => {
        const policy = ratio(p);
        // The span path and the event path build different summaries of one run.
        expect(policy.shouldFlush(summary(runId, { nodeCount: nodesA, totalCostUsd: 0.01 }))).toBe(
          policy.shouldFlush(summary(runId, { nodeCount: nodesB })),
        );
      }),
    );
  });

  it("a run kept at p is kept at every larger p", async () => {
    await fc.assert(
      fc.property(fc.string(), share, share, (runId, a, b) => {
        const [low, high] = a <= b ? [a, b] : [b, a];
        if (ratio(low).shouldFlush(summary(runId))) {
          expect(ratio(high).shouldFlush(summary(runId))).toBe(true);
        }
      }),
    );
  });

  it("places every run in [0, 1)", async () => {
    await fc.assert(
      fc.property(fc.string(), (runId) => {
        const point = runSamplePoint(runId);
        expect(point).toBeGreaterThanOrEqual(0);
        expect(point).toBeLessThan(1);
      }),
    );
  });

  it("keeps close to a share p of distinct runs", () => {
    const runs = Array.from({ length: 20_000 }, (_, i) => `run-${i}-${(i * 2654435761) >>> 0}`);
    for (const p of [0.1, 0.5, 0.9]) {
      const kept = runs.filter((runId) => ratio(p).shouldFlush(summary(runId))).length / runs.length;
      expect(Math.abs(kept - p)).toBeLessThan(0.02);
    }
  });
});
