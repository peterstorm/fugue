/**
 * The run-summary bridge: an `Observer` that emits the FULL run summary to a
 * {@link FoundryTelemetrySink}, plus every per-event emission
 * {@link AiFoundryObserver} makes. Vendor-neutral: it knows only the sink port.
 * Wrap it in a `BufferedObserver` sharing the trace tail-sampler's
 * `PersistencePolicy` so a discarded trace produces no domain events.
 */
import type { Observer } from "./observer.js";
import type { ObserverEvent, RunEndEvent } from "../types/events.js";
import { AiFoundryObserver, forwardEmission, type FoundryTelemetrySink } from "./ai-foundry-observer.js";
import { computeRunSummary } from "./buffered.js";
import { isCacheHit, mapRunSummaryToFoundry, type RunSummaryExtras } from "./foundry-event-mapping.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import { safeErrorMessage } from "../types/safe-error.js";

/** Tuning for {@link FoundryRunSummaryObserver}'s orphan-buffer sweep. */
export interface FoundryRunSummaryObserverOpts {
  /** Drop a run buffer if `run-end` never arrived within this many ms. Default 1h. */
  readonly ttlMs?: number;
  /** Sweep interval for dropping stale buffers. Default 5min. */
  readonly sweepIntervalMs?: number;
  /** Injectable clock; defaults to `Date.now`. Used by tests for deterministic eviction. */
  readonly now?: () => number;
}

/** Per-run buffer entry — events plus its latest activity timestamp. */
interface RunSummaryBuffer {
  events: ObserverEvent[];
  /** Last wall-clock time this run produced an event; refreshed per event so
   * the orphan sweep evicts INACTIVE buffers only — an active long-running
   * run is never dropped mid-run, or its summary would be silently zeroed at
   * a late run-end (SC-008). */
  lastActivityAt: number;
}

const SUMMARY_TTL_MS = 60 * 60 * 1000; // 1h
const SUMMARY_SWEEP_MS = 5 * 60 * 1000; // 5min

/**
 * A buffer lifetime must be a positive finite duration and a sweep interval a
 * finite one (0 = no timer): a NaN or negative value would silently disable
 * eviction and leave orphaned runs in memory.
 */
const requireDuration = (name: string, value: number, allowZero: boolean): number => {
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    throw new RangeError(`FoundryRunSummaryObserver ${name} must be a ${allowZero ? "non-negative" : "positive"} finite number of ms; got ${String(value)}`);
  }
  return value;
};

/**
 * Emits the FULL FR-019 run summary (SC-008) on the domain-event channel.
 *
 * `AiFoundryObserver` maps a `run-end` to the BARE summary (duration and
 * status, all the event carries). Node, retry and cache-hit counts need the
 * run's earlier events, so:
 *
 *   - every other event is forwarded to the wrapped `AiFoundryObserver`
 *     (route-decision, node-pruned, node-latency and cache-hit metrics) AND
 *     recorded for the summary;
 *   - `run-end` is NOT forwarded: the summary computed from the recorded events
 *     is emitted instead, so each run has exactly one summary, the full one.
 *
 * Cost and tokens are span-only (`ai.llm.cost_usd`, `gen_ai.usage.*`): observer
 * events do not carry them, so this summary omits `totalCostUsd`.
 *
 * Standalone it is memory-safe: a run whose `run-end` never arrives is evicted
 * after `ttlMs` without activity, as `BufferedObserver` does.
 */
export class FoundryRunSummaryObserver implements Observer {
  private readonly inner: AiFoundryObserver;
  private readonly buffered = new Map<string, RunSummaryBuffer>();
  private evictedCount = 0;
  private droppedEventCount = 0;
  private readonly ttlMs: number;
  private readonly sweepHandle: ReturnType<typeof setInterval> | null;
  private readonly now: () => number;

  constructor(
    private readonly sink: FoundryTelemetrySink,
    opts?: FoundryRunSummaryObserverOpts,
  ) {
    this.inner = new AiFoundryObserver(sink);
    this.ttlMs = requireDuration("ttlMs", opts?.ttlMs ?? SUMMARY_TTL_MS, false);
    this.now = opts?.now ?? Date.now;
    const sweepMs = requireDuration("sweepIntervalMs", opts?.sweepIntervalMs ?? SUMMARY_SWEEP_MS, true);
    if (sweepMs > 0) {
      this.sweepHandle = setInterval(() => this.evictStale(), sweepMs);
      // Don't keep the event loop alive purely to sweep an idle observer.
      this.sweepHandle.unref();
    } else {
      this.sweepHandle = null;
    }
  }

  /** Buffers dropped because `run-end` never arrived within TTL. */
  get evicted(): number {
    return this.evictedCount;
  }

  /**
   * Events left out of their run's summary because the clock was untrustworthy
   * when that run's buffer would have been opened (an unstampable buffer could
   * never be evicted). They are still forwarded per event; only that run's
   * summary counts are understated.
   */
  get droppedEvents(): number {
    return this.droppedEventCount;
  }

  /** Stop the background sweep. Call when discarding the observer. */
  close(): void {
    if (this.sweepHandle) clearInterval(this.sweepHandle);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * Hostile-seam guard for the injected clock, parity with the framework
   * BufferedObserver's readClock discipline (ADR-0080): a throwing clock must
   * never escape as an uncaught timer exception, and a non-finite stamp must
   * never silently disable eviction. Returns `null`, after a loud diagnostic,
   * when the clock cannot be trusted this cycle.
   */
  private readClock(): number | null {
    let nowMs: number;
    try {
      nowMs = this.now();
    } catch (error) {
      logFrameworkWithoutThrowing(
        "error",
        `[FoundryRunSummaryObserver] clock threw — eviction disabled this cycle: ${safeErrorMessage(error)}`,
      );
      return null;
    }
    if (!Number.isFinite(nowMs)) {
      logFrameworkWithoutThrowing(
        "warn",
        `[FoundryRunSummaryObserver] clock returned a non-finite stamp (${nowMs}) — eviction disabled this cycle`,
      );
      return null;
    }
    return nowMs;
  }

  /** Drop run buffers whose LAST ACTIVITY exceeded `ttlMs` without a run-end.
   * Eviction is inactivity-based (not open-time-based): a run that keeps
   * emitting events is alive by definition and must not be evicted mid-run,
   * or its summary would be silently zeroed at a late run-end (SC-008).
   * Public so tests can drive eviction deterministically (BufferedObserver
   * parity). */
  evictStale(): void {
    const nowMs = this.readClock();
    if (nowMs === null) return;
    const cutoff = nowMs - this.ttlMs;
    for (const [runId, buf] of this.buffered) {
      if (buf.lastActivityAt < cutoff) {
        this.buffered.delete(runId);
        this.evictedCount++;
        logFrameworkWithoutThrowing(
          "warn",
          `[FoundryRunSummaryObserver] evicted stale run buffer for runId '${runId}' — no events within ${this.ttlMs}ms and run-end never arrived`,
        );
      }
    }
  }

  observe(event: ObserverEvent): void {
    if (event.type === "run-end") {
      this.emitRunSummary(event);
      return;
    }
    // An open buffer absorbs the event even when the clock misbehaves
    // (BufferedObserver parity). The activity refresh is best-effort: a null
    // stamp leaves lastActivityAt stale, and if the clock recovers before the
    // next sweep, that sweep judges the run on the stale stamp and may evict a
    // run that is still active (its summary then undercounts). Eviction is
    // skipped only while the clock is still untrustworthy at sweep time.
    const existing = this.buffered.get(event.runId);
    const activity = this.readClock();
    if (existing !== undefined) {
      existing.events.push(event);
      if (activity !== null) existing.lastActivityAt = activity;
    } else if (activity === null) {
      this.droppedEventCount++;
      logFrameworkWithoutThrowing(
        "warn",
        `[FoundryRunSummaryObserver] clock unavailable — run buffer not opened for runId '${event.runId}'; event left out of the run summary (counted in droppedEvents), still forwarded per event`,
      );
    } else {
      this.buffered.set(event.runId, { events: [event], lastActivityAt: activity });
    }
    this.inner.observe(event);
  }

  private emitRunSummary(runEnd: RunEndEvent): void {
    const entry = this.buffered.get(runEnd.runId);
    const events = entry?.events ?? [];
    this.buffered.delete(runEnd.runId);
    if (entry === undefined) {
      // Every run reports run-start first, so no buffer means its events were
      // evicted or never stamped: the summary below undercounts, and says so here.
      logFrameworkWithoutThrowing(
        "warn",
        `[FoundryRunSummaryObserver] run-end for runId '${runEnd.runId}' with no buffered events (evicted or never opened); its run summary counts no nodes, retries or cache hits`,
      );
    }

    const summary = computeRunSummary(events, runEnd);
    // Cache-hit rule is the framework's single `isCacheHit` definition (exhaustive
    // over the skip-reason union) so this count and the per-event cache-hit metric
    // in `mapEventToFoundry` cannot drift. The `node-skipped` check narrows `e` so
    // `isCacheHit` receives the right variant.
    const cacheHitCount = events.filter(
      (e) => e.type === "node-skipped" && isCacheHit(e),
    ).length;
    const extras: RunSummaryExtras = { cacheHitCount };

    const emissions = mapRunSummaryToFoundry(summary, runEnd, extras);
    for (const emission of emissions) {
      try {
        forwardEmission(this.sink, emission);
      } catch (err) {
        // This path calls the sink directly, not through AiFoundryObserver's
        // logging, so a swallowed failure is logged here or nowhere.
        logFrameworkWithoutThrowing(
          "warn",
          `[FoundryRunSummaryObserver] sink.${emission.kind === "event" ? "trackEvent" : "trackMetric"} threw for '${emission.name}' (run summary) — swallowed: ${safeErrorMessage(err)}`,
        );
      }
    }
  }
}
