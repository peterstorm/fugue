/**
 * The per-run rollup shared by the buffering observer and the persistence
 * policy that decides whether to keep it.
 *
 * It sits in a leaf because both modules need it and each was importing the
 * other: `policy.ts` needed the summary it judges, `buffered.ts` needed the
 * policy that judges it. Neither could be read without the other.
 */
export interface RunSummary {
  readonly runId: string;
  readonly status: "ok" | "error";
  readonly totalDuration: number;
  /**
   * Nodes the run touched — NOT the same on both channels: the event side
   * counts every node with an event (attempted, skipped on a checkpoint, or
   * refused before it started), the span side only attempted nodes (each
   * `node:<id>` span). A policy that must decide alike for a run's spans and
   * events reads `status` and `retryCount`, which agree by construction.
   */
  readonly nodeCount: number;
  readonly retryCount: number;
  /**
   * Sum of LLM cost from OTel spans. Present only when computed by
   * `TailSamplingProcessor` (which reads `ai.llm.cost_usd` from span
   * attributes). `undefined` in the `BufferedObserver` path because
   * observer events don't carry cost data.
   */
  readonly totalCostUsd?: number;
  readonly freshnessViolationCount: number;
  readonly humanInterventionCount: number;
  readonly routeDecisionCount: number;
}

/**
 * A run's retries: every attempt of a node beyond its first. The one
 * definition both summary builders use — `computeRunSummary` feeds it each
 * `node-start`'s node id, the `TailSamplingProcessor` each `node:<id>` span's
 * (one span per attempt) — so the shared policy's `hadRetry()` reaches the same
 * answer for a run's events and its spans.
 */
export const retriesAmong = (attemptedNodeIds: Iterable<string>): number => {
  const attempts = new Map<string, number>();
  for (const id of attemptedNodeIds) attempts.set(id, (attempts.get(id) ?? 0) + 1);
  let retries = 0;
  for (const count of attempts.values()) retries += count - 1;
  return retries;
};
