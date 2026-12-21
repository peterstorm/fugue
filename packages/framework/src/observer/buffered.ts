import type { ObserverEvent, RunEndEvent } from "../types/events.js";
import type { Observer } from "./observer.js";
import type { PersistencePolicy } from "./policy.js";
import { fwLogger } from "../logger.js";
import { attemptDispatchEvent } from "./dispatch.js";
import { requireBufferLifetime, requireSweepInterval, type BufferLifetimeMs } from "./sweep-duration.js";
import { match } from "ts-pattern";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";

export type { RunSummary } from "./run-summary.js";
import { retriesAmong, type RunSummary } from "./run-summary.js";

export interface AggregateCounters {
  readonly runCount: number;
}

/** Pure: compute RunSummary from buffered events and the RunEndEvent. */
export function computeRunSummary(
  events: readonly ObserverEvent[],
  runEnd: RunEndEvent,
): RunSummary {
  const nodeIds = new Set<string>();
  const attempts: string[] = [];
  let freshnessViolationCount = 0;
  let humanInterventionCount = 0;
  let routeDecisionCount = 0;

  for (const e of events) {
    match(e)
      .with({ type: "node-start" }, (ev) => {
        nodeIds.add(ev.nodeId);
        attempts.push(ev.nodeId);
      })
      .with({ type: "node-end" }, (ev) => { nodeIds.add(ev.nodeId); })
      .with({ type: "node-error" }, (ev) => { nodeIds.add(ev.nodeId); })
      .with({ type: "node-skipped" }, (ev) => { nodeIds.add(ev.nodeId); })
      .with({ type: "freshness-violation" }, () => { freshnessViolationCount++; })
      .with({ type: "human-intervention" }, () => { humanInterventionCount++; })
      .with({ type: "route-decided" }, () => { routeDecisionCount++; })
      .otherwise(() => {});
  }

  return {
    runId: runEnd.runId,
    status: runEnd.status,
    totalDuration: runEnd.duration,
    nodeCount: nodeIds.size,
    retryCount: retriesAmong(attempts),
    freshnessViolationCount,
    humanInterventionCount,
    routeDecisionCount,
  };
}

interface RunBuffer {
  events: ObserverEvent[];
  /** Refreshed per event, so the orphan sweep never drops an active long-running run mid-run. */
  lastActivityAt: number;
}

interface BufferedObserverOpts {
  /** Drop a run buffer if `run-end` never arrived within this many ms: positive and finite (else RangeError). Default 1h. */
  readonly ttlMs?: number;
  /** Sweep interval for dropping stale buffers: finite, 0 = no timer (else RangeError). Default 5min. */
  readonly sweepIntervalMs?: number;
  /** Injectable clock; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Dead-letter seam for an event that fails to replay to the inner observer.
   * When omitted, failures are logged at error level and the event is dropped.
   */
  readonly onReplayFailure?: (event: ObserverEvent, error: unknown) => void;
}

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1h
const DEFAULT_SWEEP_MS = 5 * 60 * 1000; // 5min

/** Observer diagnostics must never become a second observability failure. */
const bestEffortLog = (
  level: "error" | "warn",
  message: string,
): void => {
  try {
    fwLogger()[level](message);
  } catch {
    // Accounting and cleanup remain authoritative when the logger is broken.
  }
};

/**
 * Buffers events per run and, on `run-end`, lets the persistence policy decide
 * whether to replay them to the inner observer (tail-based sampling). Runs
 * inactive for `ttlMs` are evicted to bound memory. Call `close()` (or dispose)
 * to stop the sweep.
 */
export class BufferedObserver implements Observer, Disposable {
  private readonly buffers = new Map<string, RunBuffer>();
  private runCount = 0;
  private evictedCount = 0;
  private dispatchErrorCount = 0;
  private readonly ttlMs: BufferLifetimeMs;
  private readonly sweepHandle: ReturnType<typeof setInterval> | null;
  private readonly now: () => number;

  private readonly onReplayFailure: ((event: ObserverEvent, error: unknown) => void) | null;

  constructor(
    private readonly inner: Observer,
    private readonly policy: PersistencePolicy,
    opts?: BufferedObserverOpts,
  ) {
    this.ttlMs = requireBufferLifetime("BufferedObserver", opts?.ttlMs ?? DEFAULT_TTL_MS);
    this.now = opts?.now ?? Date.now;
    this.onReplayFailure = opts?.onReplayFailure ?? null;
    const sweepMs = requireSweepInterval("BufferedObserver", opts?.sweepIntervalMs ?? DEFAULT_SWEEP_MS);
    if (sweepMs > 0) {
      this.sweepHandle = setInterval(() => this.evictStale(), sweepMs);
      // Don't keep the event loop alive purely to sweep an idle observer.
      this.sweepHandle.unref();
    } else {
      this.sweepHandle = null;
    }
  }

  /** Immutable aggregate metric snapshot. */
  get aggregates(): AggregateCounters {
    return Object.freeze({ runCount: this.runCount });
  }

  /** Buffers dropped because `run-end` never arrived within TTL. */
  get evicted(): number {
    return this.evictedCount;
  }

  /** Count of events lost to dispatch failures during replay. */
  get dispatchErrors(): number {
    return this.dispatchErrorCount;
  }

  /** Stop the background sweep. Call when discarding the observer. */
  close(): void {
    if (this.sweepHandle) clearInterval(this.sweepHandle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * Hostile-clock guard (ADR-0080): a throwing clock must not escape as an
   * uncaught timer exception, and a non-finite stamp (whose NaN cutoff would
   * silently disable eviction) is refused. Returns `null` after a diagnostic;
   * callers skip rather than compare against garbage.
   */
  private readClock(): number | null {
    let nowMs: number;
    try {
      nowMs = this.now();
    } catch (error) {
      bestEffortLog(
        "error",
        `[BufferedObserver] clock threw — eviction disabled this cycle: ${safeErrorMessage(error)}`,
      );
      return null;
    }
    if (!Number.isFinite(nowMs)) {
      bestEffortLog(
        "warn",
        `[BufferedObserver] clock returned a non-finite stamp (${safeDiagnosticRender(nowMs)}) — eviction disabled this cycle`,
      );
      return null;
    }
    return nowMs;
  }

  /** Drop run buffers inactive for longer than `ttlMs` without a run-end. */
  evictStale(): void {
    const nowMs = this.readClock();
    if (nowMs === null) return;
    const cutoff = nowMs - this.ttlMs;
    for (const [runId, buf] of this.buffers) {
      if (buf.lastActivityAt < cutoff) {
        this.buffers.delete(runId);
        this.evictedCount++;
        bestEffortLog(
          "warn",
          `[BufferedObserver] Evicting orphaned run buffer ${runId} (last activity: ${nowMs - buf.lastActivityAt}ms ago, events: ${buf.events.length})`,
        );
      }
    }
  }

  private buffer(runId: string, event: ObserverEvent): void {
    let buf = this.buffers.get(runId);
    if (!buf) {
      const createdAt = this.readClock();
      if (createdAt === null) {
        // An unstampable buffer could never be evicted: account the event as a failure instead.
        this.accountDispatchFailure(
          event,
          new Error("clock unavailable — cannot stamp run buffer; event dropped"),
          "buffer-open",
        );
        return;
      }
      buf = { events: [], lastActivityAt: createdAt };
      this.buffers.set(runId, buf);
    }
    // An open buffer absorbs the event even when the clock misbehaves; a stale
    // stamp is harmless because the sweep is disabled while the clock is broken.
    const activity = this.readClock();
    if (activity !== null) buf.lastActivityAt = activity;
    buf.events.push(event);
  }

  /**
   * The one accounting contract for a dispatch failure: count it, then route it
   * through the dead-letter seam or log it — never both, never neither.
   */
  private accountDispatchFailure(event: ObserverEvent, error: unknown, label: string): void {
    this.dispatchErrorCount++;
    if (!this.onReplayFailure) {
      bestEffortLog(
        "error",
        `[BufferedObserver] Replay failed for ${label}: ${safeErrorMessage(error)}`,
      );
      return;
    }

    try {
      this.onReplayFailure(event, error);
    } catch (deadLetterError) {
      bestEffortLog(
        "error",
        `[BufferedObserver] Replay failed for ${label}: ${safeErrorMessage(error)}; dead-letter callback also failed: ${safeErrorMessage(deadLetterError)}`,
      );
    }
  }

  observe(event: ObserverEvent): void {
    if (event.type === "run-end") {
      this.handleRunEnd(event);
    } else {
      this.buffer(event.runId, event);
    }
  }

  // Fail-open: flush on a policy error to avoid silent data loss.
  private shouldFlushRun(summary: RunSummary): boolean {
    try {
      return this.policy.shouldFlush(summary);
    } catch (policyErr) {
      bestEffortLog(
        "error",
        `[BufferedObserver] PersistencePolicy.shouldFlush threw — flushing to avoid data loss: ${safeErrorMessage(policyErr)}`,
      );
      return true;
    }
  }

  // Replay the buffered events to the inner observer, then the final run-end.
  private flushRun(events: readonly ObserverEvent[], e: RunEndEvent): void {
    let replayFailures = 0;
    for (const buffered of events) {
      const dispatch = attemptDispatchEvent(this.inner, buffered);
      if (dispatch.kind === "failed") {
        replayFailures++;
        this.accountDispatchFailure(buffered, dispatch.error, `${buffered.type}`);
      }
    }
    if (replayFailures > 0) {
      bestEffortLog(
        "error",
        `[BufferedObserver] ${replayFailures}/${events.length} events lost during replay for run ${e.runId}`,
      );
    }
    const runEndDispatch = attemptDispatchEvent(this.inner, e);
    if (runEndDispatch.kind === "failed") {
      this.accountDispatchFailure(e, runEndDispatch.error, "run-end");
    }
  }

  private handleRunEnd(e: RunEndEvent): void {
    const buf = this.buffers.get(e.runId);
    if (!buf) {
      // Usually a buggy caller or a double-finalize race.
      bestEffortLog("warn", `[BufferedObserver] onRunEnd for unknown runId=${e.runId}`);
    }
    const events = buf?.events ?? [];
    const summary = computeRunSummary(events, e);

    this.runCount++;

    const shouldFlush = this.shouldFlushRun(summary);

    try {
      if (shouldFlush) {
        this.flushRun(events, e);
      } else {
        bestEffortLog(
          "warn",
          `[BufferedObserver] Dropping ${events.length} events for run ${e.runId} (filtered by persistence policy)`,
        );
      }
    } finally {
      // Always clear the buffer, even on a flush-time throw.
      this.buffers.delete(e.runId);
    }
  }
}
