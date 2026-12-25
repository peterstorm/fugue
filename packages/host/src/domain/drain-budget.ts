/**
 * How long a worker may take to stop: its in-flight drain (`DRAIN_TIMEOUT_MS`)
 * plus its teardown. The supervisor's kill deadline and the thin-init's default
 * shutdown grace derive from it. An explicit `THIN_INIT_SHUTDOWN_GRACE_MS`
 * overrides the latter and can cut a drain short; the thin-init warns about that.
 */

export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
export const MIN_DRAIN_TIMEOUT_MS = 1000;

/** Closing the server, the reconciliation sweep, Redis and telemetry, after the drain. */
const TEARDOWN_MS = 15_000;

/** The longest delay a timer accepts. A longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Keeps `workerStopBudgetMs` within what a timer accepts. */
export const MAX_DRAIN_TIMEOUT_MS = MAX_TIMER_MS - TEARDOWN_MS;

/** The wait after which a signalled worker counts as stuck. */
export const workerStopBudgetMs = (drainTimeoutMs: number): number => drainTimeoutMs + TEARDOWN_MS;
