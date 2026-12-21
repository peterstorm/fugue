import { describe, test, expect, afterEach } from "bun:test";
import { FoundryRunSummaryObserver } from "./foundry-run-summary-observer.js";
import type { FoundryTelemetrySink } from "./ai-foundry-observer.js";
import {
  FOUNDRY_EVENT_RUN_SUMMARY,
  FOUNDRY_METRIC_NODE_CACHE_HIT,
  FOUNDRY_METRIC_RUN_LATENCY,
} from "./foundry-event-mapping.js";
import type { ObserverEvent } from "../types/events.js";
import { setFrameworkLogger, __resetFrameworkLogger, type FrameworkLogger } from "../logger.js";

/** A recording FrameworkLogger; `afterEach` restores the console default. */
const recordingFrameworkLogger = () => {
  const warns: Array<{ msg: string; args: unknown[] }> = [];
  const errors: Array<{ msg: string; args: unknown[] }> = [];
  const logger: FrameworkLogger = {
    debug: () => {},
    info: () => {},
    warn: (msg, ...args) => { warns.push({ msg, args }); },
    error: (msg, ...args) => { errors.push({ msg, args }); },
  };
  setFrameworkLogger(logger);
  return { warns, errors };
};

afterEach(() => {
  __resetFrameworkLogger();
});

/** A recording FoundryTelemetrySink fake — captures every track call. */
const recordingSink = () => {
  const events: Array<{ name: string; properties?: Record<string, string>; measurements?: Record<string, number> }> = [];
  const metrics: Array<{ name: string; value: number; properties?: Record<string, string> }> = [];
  let flushes = 0;
  const sink: FoundryTelemetrySink = {
    trackEvent: (e) => { events.push(e); },
    trackMetric: (m) => { metrics.push(m); },
    flush: async () => { flushes++; },
  };
  const summaries = () => events.filter((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY);
  return { sink, events, metrics, summaries, get flushes() { return flushes; } };
};

// ObserverEvent builders (branded ids are plain strings at runtime).
const nodeStart = (runId: string, dagId: string, nodeId: string): ObserverEvent =>
  ({ type: "node-start", runId, dagId, nodeId, kind: "llm", timestamp: new Date() } as unknown as ObserverEvent);
const nodeSkippedCheckpoint = (runId: string, dagId: string, nodeId: string): ObserverEvent =>
  ({ type: "node-skipped", runId, dagId, nodeId, reason: "checkpoint", timestamp: new Date() } as unknown as ObserverEvent);
const runEnd = (runId: string, dagId: string, status: "ok" | "error", duration: number): ObserverEvent =>
  ({ type: "run-end", runId, dagId, status, duration, timestamp: new Date() } as unknown as ObserverEvent);

describe("FoundryRunSummaryObserver — full FR-019 summary (SC-008)", () => {
  test("run-end emits ONE summary carrying nodeCount/retryCount/cacheHitCount", () => {
    const { sink, events, metrics } = recordingSink();
    const obs = new FoundryRunSummaryObserver(sink);

    // 2 distinct nodes, n1 started twice (a retry), one checkpoint cache hit.
    obs.observe(nodeStart("r1", "d1", "n1"));
    obs.observe(nodeStart("r1", "d1", "n1"));
    obs.observe(nodeStart("r1", "d1", "n2"));
    obs.observe(nodeSkippedCheckpoint("r1", "d1", "n3"));
    obs.observe(runEnd("r1", "d1", "ok", 500));

    const summaries = events.filter((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY);
    expect(summaries.length).toBe(1); // exactly one — not bare + full
    const m = summaries[0]!.measurements!;
    expect(m.durationMs).toBe(500);
    expect(m.nodeCount).toBe(3); // n1, n2, n3
    expect(m.retryCount).toBe(1); // n1 started twice
    expect(m.cacheHitCount).toBe(1); // n3 checkpoint skip

    // run-latency metric dimensioned by dagId is present.
    const latency = metrics.filter((x) => x.name === FOUNDRY_METRIC_RUN_LATENCY);
    expect(latency.length).toBe(1);
    expect(latency[0]!.value).toBe(500);
    expect(latency[0]!.properties?.dagId).toBe("d1");
  });

  test("run summary properties carry runId/dagId/status", () => {
    const { sink, events } = recordingSink();
    const obs = new FoundryRunSummaryObserver(sink);
    obs.observe(runEnd("rX", "dX", "error", 42));
    const summary = events.find((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY)!;
    expect(summary.properties).toMatchObject({ runId: "rX", dagId: "dX", status: "error" });
  });

  test("every non-run-end event reaches the per-event mapping, whether its buffer is new, open or unopenable", () => {
    const { sink, metrics } = recordingSink();
    let broken = false;
    const obs = new FoundryRunSummaryObserver(sink, {
      sweepIntervalMs: 0,
      now: () => {
        if (broken) throw new Error("clock boom");
        return 1_000;
      },
    });
    const cacheHits = () => metrics.filter((m) => m.name === FOUNDRY_METRIC_NODE_CACHE_HIT).length;

    obs.observe(nodeSkippedCheckpoint("rNew", "d1", "n1")); // opens a buffer
    expect(cacheHits()).toBe(1);
    obs.observe(nodeSkippedCheckpoint("rNew", "d1", "n2")); // joins the open buffer
    expect(cacheHits()).toBe(2);
    broken = true;
    obs.observe(nodeSkippedCheckpoint("rUnopenable", "d1", "n1")); // no buffer can be opened
    expect(obs.droppedEvents).toBe(1);
    expect(cacheHits()).toBe(3);
  });

  test("the summary omits cost, and only a checkpoint skip is a cache hit", () => {
    const { sink, events } = recordingSink();
    const obs = new FoundryRunSummaryObserver(sink, { sweepIntervalMs: 0 });
    obs.observe(nodeSkippedCheckpoint("r1", "d1", "n1"));
    obs.observe({ type: "node-skipped", runId: "r1", dagId: "d1", nodeId: "n2", reason: "already-completed", timestamp: new Date() } as unknown as ObserverEvent);
    obs.observe(runEnd("r1", "d1", "ok", 5));

    const m = events.find((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY)!.measurements!;
    expect(m.cacheHitCount).toBe(1);
    expect("totalCostUsd" in m).toBe(false);
  });

  test("interleaved runs keep separate buffers: each summary counts only its own run", () => {
    const { sink, events } = recordingSink();
    const obs = new FoundryRunSummaryObserver(sink, { sweepIntervalMs: 0 });
    obs.observe(nodeStart("r1", "d1", "a"));
    obs.observe(nodeStart("r2", "d1", "x"));
    obs.observe(nodeStart("r1", "d1", "a")); // r1 retries a
    obs.observe(nodeSkippedCheckpoint("r2", "d1", "y"));
    obs.observe(nodeStart("r2", "d1", "z"));
    obs.observe(runEnd("r1", "d1", "ok", 10));
    obs.observe(nodeStart("r2", "d1", "w")); // r2 continues after r1 ended
    obs.observe(runEnd("r2", "d1", "ok", 20));

    const summaryOf = (runId: string) =>
      events.find((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY && e.properties?.runId === runId)!.measurements!;
    expect(summaryOf("r1")).toMatchObject({ nodeCount: 1, retryCount: 1, cacheHitCount: 0 });
    expect(summaryOf("r2")).toMatchObject({ nodeCount: 4, retryCount: 0, cacheHitCount: 1 });
  });

  test("fail-tolerant: a throwing sink does not escape observe()", () => {
    const throwing: FoundryTelemetrySink = {
      trackEvent: () => { throw new Error("boom"); },
      trackMetric: () => { throw new Error("boom"); },
      flush: async () => {},
    };
    const obs = new FoundryRunSummaryObserver(throwing);
    expect(() => obs.observe(runEnd("r", "d", "ok", 1))).not.toThrow();
  });
});

describe("FoundryRunSummaryObserver — throwing sink is swallowed AND logged", () => {
  test("a throwing sink on the run-summary path is swallowed and warns via fwLogger", () => {
    const { warns } = recordingFrameworkLogger();
    const throwing: FoundryTelemetrySink = {
      trackEvent: () => { throw new Error("event-boom"); },
      trackMetric: () => { throw new Error("metric-boom"); },
      flush: async () => {},
    };
    const obs = new FoundryRunSummaryObserver(throwing);

    // run-end triggers the direct-to-sink emission path.
    expect(() => obs.observe(runEnd("rLog", "dLog", "error", 7))).not.toThrow();

    // Every swallowed emission MUST be logged (no silent failure).
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.every((w) => w.msg.includes("[FoundryRunSummaryObserver]"))).toBe(true);
    expect(warns.some((w) => w.msg.includes("swallowed"))).toBe(true);
  });

  test("a throwing diagnostic logger cannot break the guarded run tail", () => {
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: () => { throw new Error("logger unavailable"); },
      error: () => {},
    });
    const throwing: FoundryTelemetrySink = {
      trackEvent: () => { throw new Error("event-boom"); },
      trackMetric: () => { throw new Error("metric-boom"); },
      flush: async () => {},
    };
    const obs = new FoundryRunSummaryObserver(throwing);

    expect(() => obs.observe(runEnd("rSafeTail", "dSafeTail", "error", 7))).not.toThrow();
  });
});

describe("FoundryRunSummaryObserver — orphan-buffer eviction", () => {
  test("a run whose run-end never arrives is evicted after the TTL", () => {
    const { warns } = recordingFrameworkLogger();
    const { sink, events } = recordingSink();
    let t = 1_000;
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0, // no timer — eviction is driven explicitly
      now: () => t,
    });

    obs.observe(nodeStart("rOrphan", "d1", "n1"));
    obs.observe(nodeSkippedCheckpoint("rOrphan", "d1", "n2"));
    expect(obs.evicted).toBe(0);

    // Advance past the TTL (inactivity-based: last activity at t=1_000,
    // cutoff at t=1_500) and sweep: the orphaned buffer is dropped and
    // counted — the class is memory-safe standalone, not only under the
    // production wrapper.
    t = 1_600;
    obs.evictStale();
    expect(obs.evicted).toBe(1);
    expect(warns.some((w) => w.msg.includes("evicted stale run buffer for runId 'rOrphan'"))).toBe(true);

    // A LATE run-end after eviction sees an empty buffer: the summary is the
    // run-end-only baseline — no leak, no crash.
    obs.observe(runEnd("rOrphan", "d1", "ok", 10));
    const summaries = events.filter((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY);
    expect(summaries).toHaveLength(1);
  });

  test("stale eviction still completes when the framework logger throws", () => {
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: () => { throw new Error("warn transport failed"); },
      error: () => {},
    });
    const { sink } = recordingSink();
    let t = 0;
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 10,
      sweepIntervalMs: 0,
      now: () => t,
    });
    obs.observe(nodeStart("rThrowingLogger", "d1", "n1"));
    t = 11;

    expect(() => obs.evictStale()).not.toThrow();
    expect(obs.evicted).toBe(1);
  });

  test("an ACTIVE run spanning the TTL is never evicted mid-run", () => {
    const { sink, events } = recordingSink();
    let t = 0;
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0,
      now: () => t,
    });

    // Events keep arriving, far past the TTL (a long-running DAG /
    // awaiting-human run): each event refreshes lastActivityAt, so every
    // sweep sees the run alive.
    obs.observe(nodeStart("rActive", "d1", "n1"));     // lastActivityAt = 0 (opened)
    t = 400;
    obs.observe(nodeSkippedCheckpoint("rActive", "d1", "n2")); // lastActivityAt = 400
    t = 800;
    obs.evictStale(); // cutoff 300 — 400 ≥ 300: alive (activity refresh won)
    expect(obs.evicted).toBe(0);
    obs.observe(nodeSkippedCheckpoint("rActive", "d1", "n3")); // lastActivityAt = 800
    t = 1_200;
    obs.evictStale(); // cutoff 700 — 800 ≥ 700: still alive
    expect(obs.evicted).toBe(0);

    // The run-end finally arrives: the full summary is emitted — the buffer
    // was NEVER dropped, so nodeCount reflects the real run.
    t = 1_300;
    obs.observe(runEnd("rActive", "d1", "ok", 10));
    const summaries = events.filter((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.measurements!.nodeCount).toBe(3);
  });

  test("an already-open buffer absorbs events even when the clock misbehaves", () => {
    const { sink, events } = recordingSink();
    let t = 1_000;
    let broken = false;
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0,
      now: () => {
        if (broken) throw new Error("clock boom");
        return t;
      },
    });
    obs.observe(nodeStart("rHostile", "d1", "n1")); // opens the buffer
    // The clock breaks for subsequent events of the SAME run: the open buffer
    // must still absorb them (no stamp needed) — events are only dropped when
    // a NEW buffer would have to be opened unstampable.
    broken = true;
    obs.observe(nodeSkippedCheckpoint("rHostile", "d1", "n2"));
    obs.observe(nodeSkippedCheckpoint("rHostile", "d1", "n3"));
    expect(obs.droppedEvents).toBe(0);
    broken = false;
    obs.observe(runEnd("rHostile", "d1", "ok", 10));
    const summaries = events.filter((e) => e.name === FOUNDRY_EVENT_RUN_SUMMARY);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.measurements!.nodeCount).toBe(3);
  });

  test("a run that emits run-end on time is never touched by the sweep", () => {
    const { sink } = recordingSink();
    let t = 1_000;
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0,
      now: () => t,
    });
    obs.observe(nodeStart("rFresh", "d1", "n1"));
    t = 1_400; // inside the TTL
    obs.evictStale();
    expect(obs.evicted).toBe(0);

    t = 1_500; // still inside the TTL at run-end time
    obs.observe(runEnd("rFresh", "d1", "ok", 5));
    expect(obs.evicted).toBe(0);
  });

  test("a hostile injected clock cannot break observe() and disables eviction loudly for that cycle", () => {
    const { warns } = recordingFrameworkLogger();
    const { sink } = recordingSink();
    let t: number | null = 1_000;
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0,
      now: () => {
        if (t === null) throw new Error("clock boom");
        return t;
      },
    });
    // observe() skips buffering when the clock is untrustworthy (never throws).
    t = null;
    expect(() => obs.observe(nodeStart("rHostile", "d1", "n1"))).not.toThrow();
    expect(obs.droppedEvents).toBe(1);
    const obs2 = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0,
      now: () => Number.NaN,
    });
    obs2.observe(nodeStart("rNaN", "d1", "n1"));
    obs2.evictStale();
    expect(warns.some((w) => w.msg.includes("clock returned a non-finite stamp"))).toBe(true);
  });

  test("hostile clock values and a throwing framework logger cannot escape the guard", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    setFrameworkLogger({
      debug: () => {},
      info: () => {},
      warn: () => { throw new Error("warn transport failed"); },
      error: () => { throw new Error("error transport failed"); },
    });
    const { sink } = recordingSink();
    const obs = new FoundryRunSummaryObserver(sink, {
      ttlMs: 500,
      sweepIntervalMs: 0,
      now: () => { throw revoked.proxy; },
    });

    expect(() => obs.observe(nodeStart("rHostile", "d1", "n1"))).not.toThrow();
    expect(() => obs.evictStale()).not.toThrow();
    expect(obs.droppedEvents).toBe(1);
  });
});

describe("FoundryRunSummaryObserver — configuration and lifecycle", () => {
  test("refuses a lifetime or sweep interval that would silently disable eviction", () => {
    const { sink } = recordingSink();
    for (const ttlMs of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY]) {
      expect(() => new FoundryRunSummaryObserver(sink, { ttlMs, sweepIntervalMs: 0 })).toThrow(RangeError);
    }
    for (const sweepIntervalMs of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      expect(() => new FoundryRunSummaryObserver(sink, { sweepIntervalMs })).toThrow(RangeError);
    }
  });

  test("the background sweep evicts an orphaned run by itself, and stops after close()", async () => {
    const { sink } = recordingSink();
    let t = 0;
    const obs = new FoundryRunSummaryObserver(sink, { ttlMs: 5, sweepIntervalMs: 5, now: () => t });
    obs.observe(nodeStart("rOrphan", "d1", "n1"));
    t = 100;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(obs.evicted).toBe(1);

    obs.close();
    obs.observe(nodeStart("rLater", "d1", "n1"));
    t = 200;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(obs.evicted).toBe(1);
  });

  test("a run-end with no buffered events warns that its summary undercounts", () => {
    const { warns } = recordingFrameworkLogger();
    const { sink, summaries } = recordingSink();
    const obs = new FoundryRunSummaryObserver(sink, { sweepIntervalMs: 0 });
    obs.observe(runEnd("rLost", "d1", "ok", 3));
    expect(summaries()).toHaveLength(1);
    expect(warns.some((w) => w.msg.includes("run-end for runId 'rLost' with no buffered events"))).toBe(true);
  });
});
