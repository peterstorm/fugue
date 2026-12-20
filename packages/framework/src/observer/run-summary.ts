/**
 * The per-run rollup judged by the persistence policy. A leaf module, so
 * `policy.ts` and `buffered.ts` need not import each other.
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
  /** Sum of span LLM cost; set only by `TailSamplingProcessor` (events carry no cost). */
  readonly totalCostUsd?: number;
  readonly freshnessViolationCount: number;
  readonly humanInterventionCount: number;
  readonly routeDecisionCount: number;
}

/**
 * A run's retries: every attempt of a node beyond its first. Shared by both
 * summary builders (event `node-start`s, `node:<id>` spans), so `hadRetry()`
 * agrees for a run's events and spans.
 */
export const retriesAmong = (attemptedNodeIds: Iterable<string>): number => {
  const attempts = new Map<string, number>();
  for (const id of attemptedNodeIds) attempts.set(id, (attempts.get(id) ?? 0) + 1);
  let retries = 0;
  for (const count of attempts.values()) retries += count - 1;
  return retries;
};
