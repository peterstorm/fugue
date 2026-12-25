/**
 * How long a worker may take to stop: its in-flight drain (`DRAIN_TIMEOUT_MS`)
 * plus its teardown. The three processes of a pod share it, so none of them kills
 * a worker that is still within its own budget.
 */

export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
export const MIN_DRAIN_TIMEOUT_MS = 1000;

/** Closing the server, the reconciliation sweep, Redis and telemetry, after the drain. */
const TEARDOWN_MS = 15_000;

/** The wait after which a signalled worker counts as stuck. */
export const workerStopBudgetMs = (drainTimeoutMs: number): number => drainTimeoutMs + TEARDOWN_MS;
