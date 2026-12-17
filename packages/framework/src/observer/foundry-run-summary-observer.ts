/**
 * The run-summary bridge: an `Observer` that emits the FULL run summary to a
 * {@link FoundryTelemetrySink}, plus every per-event emission
 * {@link AiFoundryObserver} makes.
 *
 * The bare `run-end` event carries only duration and status. Node count, retry
 * count and cache-hit count need the run's earlier events, so this observer
 * buffers them per run and, at `run-end`, emits the summary computed from them
 * instead of the bare one. Vendor-neutral: it knows only the sink port.
 *
 * Wrap it in a `BufferedObserver` sharing the trace tail-sampler's
 * `PersistencePolicy` so a discarded trace produces no domain events.
 */
import type { Observer } from "./observer.js";
import type { ObserverEvent, RunEndEvent } from "../types/events.js";
import { AiFoundryObserver, forwardEmission, type FoundryTelemetrySink } from "./ai-foundry-observer.js";
import { computeRunSummary } from "./buffered.js";
import { isCacheHit, mapRunSummaryToFoundry, type RunSummaryExtras } from "./foundry-event-mapping.js";
import { fwLogger } from "../logger.js";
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

const logFrameworkWithoutThrowing = (
  level: "warn" | "error",
  message: string,
): void => {
  try {
    fwLogger()[level](message);
  } catch {
    // Diagnostics cannot turn a guarded observability seam into a throw path.
  }
};

/**
 * Emits the FULL FR-019 run summary (SC-008) on the domain-event channel.
 *
 * `BufferedObserver` replays a run's buffered events one-by-one to its inner
 * observer and then the `run-end`. The framework's `AiFoundryObserver` maps each
 * event via `mapEventToFoundry`, which for `run-end` emits only the BARE summary
 * (duration + status — the fields the bare event guarantees). To satisfy SC-008
 * (every completed run produces a summary carrying nodeCount / retryCount /
 * cacheHitCount on this domain-event channel) we bridge here:
 *
 *   - non-`run-end` events: forward to the wrapped `AiFoundryObserver`
 *     (route-decision, node-pruned, node-latency / cache-hit metrics) AND record
 *     them so the summary can be computed; and
 *   - `run-end`: compute `computeRunSummary(buffered, runEnd)` plus the
 *     cacheHitCount (count of `node-skipped reason=checkpoint` events, default 0)
 *     and emit the COMPLETE summary via `mapRunSummaryToFoundry`. We do NOT
 *     forward `run-end` to `AiFoundryObserver`, so the run-summary event is
 *     emitted exactly ONCE (the full one), never the bare one too.
 *
 * Cost and token totals are span-only because observer events do not carry
 * them (`ai.llm.cost_usd` / `gen_ai.usage.*` live on OTel spans). This channel
 * therefore emits node/retry/cache summary metrics and intentionally omits
 * `totalCostUsd`; `mapRunSummaryToFoundry` drops the absent value.
 * `cacheHitCount` is knowable here and is always supplied so the SC-008
 * domain-event guarantee holds.
 *
 * This observer is fail-tolerant in the same spirit as `AiFoundryObserver`: it
 * is invoked inside `BufferedObserver`'s guarded replay loop, and it forwards
 * each emission independently through the sink (which the wrapped observer
 * already guards). A throw in summary mapping is contained per the buffered
 * replay's try/catch.
 */
export class FoundryRunSummaryObserver implements Observer {
  private readonly inner: AiFoundryObserver;
  // Inner buffer keyed by runId. Per-run entries are normally bounded by their
  // own terminal `run-end` (`emitRunSummary` → `this.buffered.delete`); the
  // TTL sweep mirrors the framework `BufferedObserver`'s orphan-eviction
  // discipline so a run that never emits `run-end` (crash, abandoned run)
  // cannot leak its buffer — the class is memory-safe STANDALONE, not only
  // under the production wrapper contract.
  private readonly buffered = new Map<string, RunSummaryBuffer>();
  /** Buffers dropped because `run-end` never arrived within TTL. Useful for monitoring. */
  evicted = 0;
  /** Buffering events dropped because the clock was untrustworthy when the
   * run buffer would have been opened (a hostile clock must not orphan a
   * buffer that could never be evicted — BufferedObserver parity). */
  droppedEvents = 0;
  private readonly ttlMs: number;
  private readonly sweepHandle: ReturnType<typeof setInterval> | null;
  private readonly now: () => number;

  constructor(
    private readonly sink: FoundryTelemetrySink,
    opts?: FoundryRunSummaryObserverOpts,
  ) {
    this.inner = new AiFoundryObserver(sink);
    this.ttlMs = opts?.ttlMs ?? SUMMARY_TTL_MS;
    this.now = opts?.now ?? Date.now;
    const sweepMs = opts?.sweepIntervalMs ?? SUMMARY_SWEEP_MS;
    if (sweepMs > 0) {
      this.sweepHandle = setInterval(() => this.evictStale(), sweepMs);
      // Don't keep the event loop alive purely to sweep an idle observer.
      this.sweepHandle.unref();
    } else {
      this.sweepHandle = null;
    }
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
        `[FoundryRunSummaryObserver] clock returned a non-finite stamp (${String(nowMs)}) — eviction disabled this cycle`,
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
        this.evicted++;
        logFrameworkWithoutThrowing(
          "warn",
          `[FoundryRunSummaryObserver] evicted stale run buffer for runId '${String(runId)}' — no events within ${this.ttlMs}ms and run-end never arrived`,
        );
      }
    }
  }

  observe(event: ObserverEvent): void {
    if (event.type === "run-end") {
      this.emitRunSummary(event);
      return;
    }
    // The open-buffer branch absorbs the event even when the clock
    // misbehaves (BufferedObserver parity): the activity refresh is
    // best-effort — a null stamp leaves lastActivityAt stale, but the sweep
    // is disabled that cycle anyway (readClock gate), so no active run is
    // evicted on stale data while the clock is broken. Events are dropped
    // ONLY when a NEW buffer would have to be opened unstampable.
    const existing = this.buffered.get(event.runId);
    const activity = this.readClock();
    if (existing !== undefined) {
      existing.events.push(event);
      if (activity !== null) existing.lastActivityAt = activity;
      this.inner.observe(event);
      return;
    }
    if (activity === null) {
      this.droppedEvents++;
      logFrameworkWithoutThrowing(
        "warn",
        `[FoundryRunSummaryObserver] clock unavailable — run buffer not opened for runId '${String(event.runId)}'; event dropped (counted)`,
      );
      return this.inner.observe(event);
    }
    const opened: RunSummaryBuffer = {
      events: [event],
      lastActivityAt: activity,
    };
    this.buffered.set(event.runId, opened);
    this.inner.observe(event);
  }

  private emitRunSummary(runEnd: RunEndEvent): void {
    const entry = this.buffered.get(runEnd.runId);
    const events = entry?.events ?? [];
    this.buffered.delete(runEnd.runId);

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
        // Fail-tolerant: a misbehaving sink must not break the run's tail. This
        // run-summary path calls `this.sink` DIRECTLY (it never routes through
        // AiFoundryObserver, which does its own logging), so the swallow MUST be
        // logged here or the failure would be invisible. Mirror the framework
        // observer's warn so a dropped run-summary emission is still observable.
        logFrameworkWithoutThrowing(
          "warn",
          `[FoundryRunSummaryObserver] sink.${emission.kind === "event" ? "trackEvent" : "trackMetric"} threw for '${emission.name}' (run summary) — swallowed: ${safeErrorMessage(err)}`,
        );
      }
    }
  }
}
