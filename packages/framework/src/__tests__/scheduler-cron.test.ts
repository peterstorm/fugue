// CronScheduler integration tests — FR-064, SC-007
// Uses injected `now` clock + real short-delay timers for timer-based tests.

import { describe, it, expect } from "bun:test";
import { computeBackoffMs } from "../scheduler/fire-chain.js";
import { markerFiredKey } from "../scheduler/markers.js";
import { createCronScheduler } from "../scheduler/scheduler.js";
import { __resetFrameworkLogger, setFrameworkLogger } from "../logger.js";
import type { TaskConfig, TaskRegistry } from "../scheduler/types.js";
import type { MarkerStore } from "../queue/types.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeRegistry(
  entries: Array<{ id: string; cron?: string; validForMs?: number; dependsOn?: string[] }>,
): TaskRegistry {
  return new Map(
    entries.map((e) => [
      e.id,
      {
        id: e.id,
        cron: e.cron ?? "* * * * *",
        validForMs: e.validForMs ?? 60_000,
        dependsOn: e.dependsOn,
      } satisfies TaskConfig,
    ]),
  );
}

/** In-memory MarkerStore — stores keys with optional expiry */
function makeMarkerStore(): MarkerStore & { clear(): void } {
  const store = new Map<string, number>(); // key → expiry epoch ms (Infinity = never)

  return {
    async set(key, ttlSeconds) {
      store.set(key, Date.now() + ttlSeconds * 1000);
    },
    async exists(key) {
      const exp = store.get(key);
      if (exp === undefined) return false;
      if (exp === Infinity) return true;
      return Date.now() < exp;
    },
    async delete(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

/**
 * Fault-injection marker store.
 * `failOn(key, op)` returns true → that call throws instead of succeeding.
 */
function makeFaultyMarkerStore(opts: {
  failOn: (key: string, op: "set" | "exists" | "delete") => boolean;
}): MarkerStore & { clear(): void } {
  const base = makeMarkerStore();
  return {
    async set(key, ttlSeconds) {
      if (opts.failOn(key, "set")) throw new Error(`Injected set failure for key "${key}"`);
      return base.set(key, ttlSeconds);
    },
    async exists(key) {
      if (opts.failOn(key, "exists")) throw new Error(`Injected exists failure for key "${key}"`);
      return base.exists(key);
    },
    async delete(key) {
      if (opts.failOn(key, "delete")) throw new Error(`Injected delete failure for key "${key}"`);
      return base.delete(key);
    },
    clear() {
      base.clear();
    },
  };
}

/**
 * Returns a `now` supplier that makes the next `* * * * *` fire happen in
 * `delayMs` milliseconds of real wall-clock time.
 *
 * Strategy: set the "fake now" to the millisecond just before a minute
 * boundary so that cron-parser's next() returns a date that is roughly
 * `delayMs` ms in the future relative to real time.
 */
function makeNowSupplierForDelay(delayMs: number): () => Date {
  // Find the nearest upcoming minute boundary
  const realNow = Date.now();
  let nextMinuteBoundary = Math.ceil(realNow / 60_000) * 60_000;
  // Never anchor against an HOUR boundary: tests assume an hourly cron
  // (`0 * * * *`) is far away from the fake now, but in the last minute of a
  // real hour the next minute boundary IS the hour boundary — the hourly task
  // would fire `delayMs` later and the test flakes once per hour (observed at
  // 05:59 UTC in CI). Shifting back 30 minutes keeps every minute-cron delay
  // identical while pushing the next hour boundary ~30 minutes out.
  if (nextMinuteBoundary % 3_600_000 === 0) {
    nextMinuteBoundary -= 30 * 60_000;
  }
  // We want: cronNextDate - fakeNow = delayMs
  // cronNextDate = nextMinuteBoundary (or the one after)
  // fakeNow = nextMinuteBoundary - delayMs
  const fakeNowMs = nextMinuteBoundary - delayMs;
  const fakeDate = new Date(fakeNowMs);
  return () => fakeDate;
}

/** Helper: wait for `ms` real milliseconds */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Timer-based tests (use real short delays via injected now)
// ---------------------------------------------------------------------------

describe("createCronScheduler — reconcile", () => {
  it("arms a timer that fires the task when the cron time arrives", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();

    // Place the next minute boundary 30ms from now (real time)
    const getNow = makeNowSupplierForDelay(30);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    scheduler.reconcile(makeRegistry([{ id: "A" }]));

    // Before the timer fires
    expect(enqueuedTasks).toHaveLength(0);

    // Wait long enough for the 30ms timer to fire + async settle
    await wait(80);

    // The task must have fired at least once; may fire more if the re-arm delay is short
    expect(enqueuedTasks.length).toBeGreaterThanOrEqual(1);
    expect(enqueuedTasks[0]!.id).toBe("A");

    scheduler.stop();
  }, 500);

  it("does NOT fire before the cron time", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();

    // Place the next fire 200ms away — we'll only wait 50ms
    const getNow = makeNowSupplierForDelay(200);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    scheduler.reconcile(makeRegistry([{ id: "A" }]));

    await wait(50); // only half the delay

    expect(enqueuedTasks).toHaveLength(0);

    scheduler.stop();
  }, 500);

  it("stop() clears all timers — no fires after stop()", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();

    const getNow = makeNowSupplierForDelay(30);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    scheduler.reconcile(makeRegistry([{ id: "A" }]));
    scheduler.stop(); // cancel immediately

    await wait(80); // wait past the would-be fire time

    expect(enqueuedTasks).toHaveLength(0);
  }, 500);

  it("reconcile removes a task that is no longer in desired registry", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();

    const getNow = makeNowSupplierForDelay(50);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    // Arm A and B
    scheduler.reconcile(makeRegistry([{ id: "A" }, { id: "B" }]));
    // Remove A
    scheduler.reconcile(makeRegistry([{ id: "B" }]));

    await wait(120);

    const firedIds = enqueuedTasks.map((t) => t.id);
    expect(firedIds).not.toContain("A");
    expect(firedIds).toContain("B");

    scheduler.stop();
  }, 500);

  it("reconcile re-arms a task with updated config", async () => {
    const enqueuedTasks: Array<{ id: string; cron: string }> = [];
    const markers = makeMarkerStore();

    // First config: fires in 50ms (minute boundary 50ms away)
    const firstNow = makeNowSupplierForDelay(50);

    let currentNow = firstNow;
    const scheduler = createCronScheduler(markers, {
      now: () => currentNow(),
      enqueue: async (task) => {
        enqueuedTasks.push({ id: task.id, cron: task.cron });
      },
    });

    scheduler.reconcile(makeRegistry([{ id: "A", cron: "* * * * *" }]));

    // Update with hourly cron — this re-arms with a 3600s delay, so it won't fire soon
    // cron-parser with hourly cron from near the beginning of the hour → next fire ~3600s
    scheduler.reconcile(makeRegistry([{ id: "A", cron: "0 * * * *" }]));

    // Wait past the original 50ms window
    await wait(100);

    // The hourly task should NOT have fired (delay is ~3600s, not 50ms)
    const hourlyFires = enqueuedTasks.filter((e) => e.cron === "0 * * * *");
    expect(hourlyFires).toHaveLength(0);

    scheduler.stop();
  }, 500);

  it("skips cyclic tasks during reconcile", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();

    const getNow = makeNowSupplierForDelay(30);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    // Cycle: A→B→A
    const cyclicReg: TaskRegistry = new Map([
      ["A", { id: "A", cron: "* * * * *", validForMs: 60_000, dependsOn: ["B"] }],
      ["B", { id: "B", cron: "* * * * *", validForMs: 60_000, dependsOn: ["A"] }],
    ]);

    scheduler.reconcile(cyclicReg);
    await wait(80);

    // Neither should have been enqueued
    expect(enqueuedTasks).toHaveLength(0);

    scheduler.stop();
  }, 500);
});

// ---------------------------------------------------------------------------
// resolveDependents tests (no timers needed)
// ---------------------------------------------------------------------------

describe("createCronScheduler — resolveDependents", () => {
  it("enqueues a dependent task when upstream completes", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    // B depends on A
    const reg = makeRegistry([
      { id: "A" },
      { id: "B", dependsOn: ["A"] },
    ]);
    scheduler.reconcile(reg);

    await scheduler.resolveDependents("A", fakeNow);

    expect(enqueuedTasks.map((t) => t.id)).toContain("B");

    scheduler.stop();
  });

  it("does NOT enqueue a dependent that was already fired", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    const reg = makeRegistry([
      { id: "A" },
      { id: "B", dependsOn: ["A"] },
    ]);
    scheduler.reconcile(reg);

    // Pre-set the fired marker for B
    await markers.set(markerFiredKey("B"), 3600);

    await scheduler.resolveDependents("A", fakeNow);

    const bEnqueues = enqueuedTasks.filter((t) => t.id === "B");
    expect(bEnqueues).toHaveLength(0);

    scheduler.stop();
  });

  it("does not enqueue dependent when not all its upstream tasks have completed", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    // C depends on both A and B
    const reg = makeRegistry([
      { id: "A" },
      { id: "B" },
      { id: "C", dependsOn: ["A", "B"] },
    ]);
    scheduler.reconcile(reg);

    // Only A completes
    await scheduler.resolveDependents("A", fakeNow);

    // C should NOT be enqueued yet
    expect(enqueuedTasks.map((t) => t.id)).not.toContain("C");

    // B completes
    await scheduler.resolveDependents("B", fakeNow);

    // Now C should be enqueued
    expect(enqueuedTasks.map((t) => t.id)).toContain("C");

    scheduler.stop();
  });

  it("enqueues exactly once when resolveDependents is called twice (idempotent)", async () => {
    const enqueuedTasks: TaskConfig[] = [];
    const markers = makeMarkerStore();
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => { enqueuedTasks.push(task); },
    });

    const reg = makeRegistry([
      { id: "A" },
      { id: "B", dependsOn: ["A"] },
    ]);
    scheduler.reconcile(reg);

    await scheduler.resolveDependents("A", fakeNow);
    await scheduler.resolveDependents("A", fakeNow); // duplicate

    const bEnqueues = enqueuedTasks.filter((t) => t.id === "B");
    expect(bEnqueues).toHaveLength(1);

    scheduler.stop();
  });
});

// ---------------------------------------------------------------------------
// stop() tests
// ---------------------------------------------------------------------------

describe("createCronScheduler — stop()", () => {
  it("stop() prevents further task execution", async () => {
    const fired: string[] = [];
    const markers = makeMarkerStore();

    const getNow = makeNowSupplierForDelay(50);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { fired.push(task.id); },
    });

    scheduler.reconcile(makeRegistry([{ id: "A" }, { id: "B" }, { id: "C" }]));
    scheduler.stop(); // cancel all

    await wait(120);

    expect(fired).toHaveLength(0);
  }, 500);
});

/**
 * Capture `console.error` for one test and restore it afterwards.
 *
 * Five tests hand-rolled the save/spy/restore-in-finally triple; the restore is
 * the part that must never be forgotten — a leaked spy silently swallows every
 * later test's diagnostics in the same process.
 */
const captureConsoleError = (): { readonly errors: string[]; readonly restore: () => void } => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  return { errors, restore: () => { console.error = original; } };
};

// ---------------------------------------------------------------------------
// Error-path tests
// ---------------------------------------------------------------------------

describe("createCronScheduler — handleFire enqueue error path", () => {
  it("logs the enqueue failure, escalates into the backoff timer, and does not write the fired marker", async () => {
    const { errors, restore: restoreConsoleError } = captureConsoleError();
    const warnings: string[] = [];
    const originalConsoleWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };

    let enqueueCallCount = 0;
    const markers = makeMarkerStore();

    const getNow = makeNowSupplierForDelay(30);

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (_task) => {
        enqueueCallCount++;
        // Every attempt throws so the test can assert the failure-only path
        // without racing the 1s backoff timer.
        throw new Error("simulated enqueue failure");
      },
    });

    scheduler.reconcile(makeRegistry([{ id: "A" }]));

    // Wait long enough for the first fire (30ms) plus settle.
    await wait(80);

    try {
      // First fire ran the failing enqueue exactly once.
      expect(enqueueCallCount).toBe(1);

      // Enqueue failure must be logged.
      const hasEnqueueError = errors.some((e) => e.includes("enqueue failed") && e.includes('"A"'));
      expect(hasEnqueueError).toBe(true);

      // Failure is rethrown from handleFire → the timer .catch path fires →
      // rescheduleTaskWithBackoff is called → the backoff warning is logged.
      const hasBackoffWarning = warnings.some(
        (w) => w.includes("backing off task") && w.includes('"A"'),
      );
      expect(hasBackoffWarning).toBe(true);

      // Marker is only set on successful enqueue — not on the failure path.
      const firedMarkerExists = await markers.exists(markerFiredKey("A"));
      expect(firedMarkerExists).toBe(false);
    } finally {
      restoreConsoleError();
      console.warn = originalConsoleWarn;
      scheduler.stop();
    }
  }, 500);
});

describe("createCronScheduler — resolveDependents per-dependent error path", () => {
  it("continues processing remaining dependents when one enqueue throws", async () => {
    const { errors, restore: restoreConsoleError } = captureConsoleError();

    const enqueuedIds: string[] = [];
    let enqueueCallCount = 0;
    const markers = makeMarkerStore();
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => {
        enqueueCallCount++;
        if (enqueueCallCount === 1) {
          // First dependent enqueue fails
          throw new Error("simulated dep enqueue failure");
        }
        enqueuedIds.push(task.id);
      },
    });

    // A has two dependents: B and C. B's first enqueue attempt will throw,
    // but retryAsync will succeed on the second attempt.
    const reg = makeRegistry([
      { id: "A" },
      { id: "B", dependsOn: ["A"] },
      { id: "C", dependsOn: ["A"] },
    ]);
    scheduler.reconcile(reg);

    try {
      await scheduler.resolveDependents("A", fakeNow);

      // Both B and C must be enqueued (B succeeds on retry)
      expect(enqueuedIds).toContain("B");
      expect(enqueuedIds).toContain("C");

      // retryAsync logs the per-attempt failure
      const hasRetryError = errors.some((e) => e.includes("attempt 1/3 failed"));
      expect(hasRetryError).toBe(true);
    } finally {
      restoreConsoleError();
      scheduler.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Fault-injection tests (marker store failures)
// ---------------------------------------------------------------------------

describe("createCronScheduler — markers.set(completed) failure in resolveDependents", () => {
  it("logs error and does not enqueue any dependents when completed marker write fails", async () => {
    const { errors, restore: restoreConsoleError } = captureConsoleError();

    const enqueuedIds: string[] = [];
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    // Fail on the completed:* key write
    const markers = makeFaultyMarkerStore({
      failOn: (key, op) => op === "set" && key.includes(":completed"),
    });

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => { enqueuedIds.push(task.id); },
    });

    const reg = makeRegistry([
      { id: "A" },
      { id: "B", dependsOn: ["A"] },
    ]);
    scheduler.reconcile(reg);

    try {
      await scheduler.resolveDependents("A", fakeNow);

      // error logged — retryAsync logs per-attempt failures, scheduler logs permanent failure
      const hasCompletedError = errors.some((e) => e.includes("markers.set(completed)") && e.includes("failed"));
      expect(hasCompletedError).toBe(true);

      // no dependents enqueued
      expect(enqueuedIds).toHaveLength(0);
    } finally {
      restoreConsoleError();
      scheduler.stop();
    }
  });
});

describe("createCronScheduler — markers.set(fired) failure in handleFire", () => {
  it("logs error but still enqueues the task when fired marker write fails (enqueue is idempotent)", async () => {
    const { errors, restore: restoreConsoleError } = captureConsoleError();

    const enqueuedIds: string[] = [];

    // Fire in 30ms real time; fail the fired marker write
    const getNow = makeNowSupplierForDelay(30);
    const markers = makeFaultyMarkerStore({
      failOn: (key, op) => op === "set" && key.includes(":fired"),
    });

    const scheduler = createCronScheduler(markers, {
      now: getNow,
      enqueue: async (task) => { enqueuedIds.push(task.id); },
    });

    scheduler.reconcile(makeRegistry([{ id: "A" }]));

    // Wait for the timer to fire and async settle
    await wait(80);

    try {
      // error logged
      const hasFiredError = errors.some((e) => e.includes('markers.set(fired) failed for task "A"'));
      expect(hasFiredError).toBe(true);

      // enqueue WAS called — marker write happens after enqueue in the new ordering
      expect(enqueuedIds).toContain("A");
    } finally {
      restoreConsoleError();
      scheduler.stop();
    }
  }, 500);
});

describe("createCronScheduler — dependent markers.set(fired) failure does not block enqueue", () => {
  it("logs error but still enqueues the dependent whose fired marker write fails (enqueue is idempotent)", async () => {
    const { errors, restore: restoreConsoleError } = captureConsoleError();

    const enqueuedIds: string[] = [];
    const fakeNow = new Date("2024-01-01T00:00:00.000Z");

    // Fail the fired marker write only for dependent "B"
    const markers = makeFaultyMarkerStore({
      failOn: (key, op) => op === "set" && key === "scheduler:B:fired",
    });

    const scheduler = createCronScheduler(markers, {
      now: () => fakeNow,
      enqueue: async (task) => { enqueuedIds.push(task.id); },
    });

    // A has two dependents: B and C. B's fired marker write will fail (after enqueue).
    const reg = makeRegistry([
      { id: "A" },
      { id: "B", dependsOn: ["A"] },
      { id: "C", dependsOn: ["A"] },
    ]);
    scheduler.reconcile(reg);

    try {
      await scheduler.resolveDependents("A", fakeNow);

      // error logged for B's fired marker failure (now retried 3 times via retryAsync)
      const hasBFiredError = errors.some((e) =>
        e.includes('markers.set(fired)') && e.includes('dependent "B"'),
      );
      expect(hasBFiredError).toBe(true);

      // B IS enqueued — enqueue happens before marker write in the new ordering
      expect(enqueuedIds).toContain("B");

      // C is also enqueued
      expect(enqueuedIds).toContain("C");
    } finally {
      restoreConsoleError();
      scheduler.stop();
    }
  });
});

/** Route framework warn/error lines into arrays for one test. */
const captureFrameworkLog = (): { readonly warnings: string[]; readonly errors: string[] } => {
  const warnings: string[] = [];
  const errors: string[] = [];
  setFrameworkLogger({
    debug() {},
    info() {},
    warn(msg: string) { warnings.push(msg); },
    error(msg: string) { errors.push(msg); },
  });
  return { warnings, errors };
};

/** Record every `setTimeout` delay while still scheduling the real timer. */
const recordTimerDelays = (): { readonly delays: number[]; readonly restore: () => void } => {
  const delays: number[] = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return original(fn, ms);
  }) as typeof setTimeout;
  return { delays, restore: () => { globalThis.setTimeout = original; } };
};

/**
 * A clock and `setTimeout` that move together, only when told to: `wake` runs
 * the oldest live timer, with the clock some milliseconds off the time it asked for.
 */
const manualTime = (start: Date) => {
  let clock = start;
  let nextHandle = 1;
  const live = new Map<number, { readonly fn: () => void; readonly ms: number }>();
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    live.set(nextHandle, { fn, ms: ms ?? 0 });
    return nextHandle++;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: number) => { live.delete(handle); }) as unknown as typeof clearTimeout;
  return {
    now: () => clock,
    delays: () => [...live.values()].map((timer) => timer.ms),
    wake: async (skewMs = 0) => {
      const [handle, timer] = [...live][0] ?? [];
      if (handle === undefined || timer === undefined) throw new Error("no live timer");
      live.delete(handle);
      clock = new Date(clock.getTime() + timer.ms + skewMs);
      timer.fn();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    },
    restore: () => {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    },
  };
};

const ONE_TIMER_MS = 2 ** 31 - 1;

/** Run `body` with a scheduler on manual time, starting at noon on 2 December 2026. */
const onManualTime = async (
  body: (t: ReturnType<typeof manualTime>, s: ReturnType<typeof createCronScheduler>, firedAt: Date[]) => Promise<void>,
): Promise<void> => {
  const time = manualTime(new Date(2026, 11, 2, 12, 0, 0));
  const firedAt: Date[] = [];
  const scheduler = createCronScheduler(makeMarkerStore(), {
    now: time.now,
    enqueue: async (_task, at) => { firedAt.push(at); },
  });
  try {
    await body(time, scheduler, firedAt);
  } finally {
    time.restore();
    await scheduler.stop();
  }
};

// Two months and a day away: more than two full timers.
const FAR = { id: "A", cron: "0 5 3 2 *" };
const FAR_FIRE = new Date(2027, 1, 3, 5, 0, 0);

describe("createCronScheduler — a fire further away than one timer can wait", () => {
  it("waits in steps a timer can hold, and fires only at the cron time", () =>
    onManualTime(async (time, scheduler, firedAt) => {
      scheduler.reconcile(makeRegistry([FAR]));
      for (const step of [1, 2]) {
        expect([step, time.delays()]).toEqual([step, [ONE_TIMER_MS]]);
        await time.wake();
        expect(firedAt).toEqual([]);
      }
      await time.wake();
      expect(firedAt).toEqual([FAR_FIRE]);
    }));

  it("reads the clock at each step, so time lost in a suspend does not delay the fire", () =>
    onManualTime(async (time, scheduler, firedAt) => {
      scheduler.reconcile(makeRegistry([FAR]));
      await time.wake(3 * 86_400_000);
      await time.wake();
      await time.wake();
      expect(firedAt).toEqual([FAR_FIRE]);
    }));

  it("removing or stopping a task partway leaves no timer", () =>
    onManualTime(async (time, scheduler) => {
      scheduler.reconcile(makeRegistry([FAR]));
      await time.wake();
      scheduler.reconcile(new Map());
      expect(time.delays()).toEqual([]);

      scheduler.reconcile(makeRegistry([FAR]));
      await time.wake();
      await scheduler.stop();
      expect(time.delays()).toEqual([]);
    }));

  it("changing a task partway replaces its timer", () =>
    onManualTime(async (time, scheduler) => {
      scheduler.reconcile(makeRegistry([FAR]));
      await time.wake();
      scheduler.reconcile(makeRegistry([{ id: "A", cron: "* * * * *" }]));
      expect(time.delays()).toHaveLength(1);
      expect(time.delays()[0]).toBeLessThanOrEqual(60_000);
    }));
});

describe("createCronScheduler — re-arming", () => {
  it("a timer that wakes just before the due time does not fire that time twice", () =>
    onManualTime(async (time, scheduler, firedAt) => {
      scheduler.reconcile(makeRegistry([{ id: "A", cron: "0 13 * * *" }]));
      await time.wake(-5);
      expect(firedAt).toHaveLength(1);
      expect(time.delays()).toEqual([86_400_000 + 5]);
    }));

  it("stopping while a fire is under way leaves no timer", async () => {
    const time = manualTime(new Date(2026, 11, 2, 12, 0, 0));
    let finishEnqueue: () => void = () => {};
    const scheduler = createCronScheduler(makeMarkerStore(), {
      now: time.now,
      enqueue: () => new Promise<void>((resolve) => { finishEnqueue = resolve; }),
    });
    try {
      scheduler.reconcile(makeRegistry([{ id: "A" }]));
      await time.wake();
      const stopped = scheduler.stop();
      finishEnqueue();
      await stopped;
      expect(time.delays()).toEqual([]);
    } finally {
      time.restore();
    }
  });

  it("a cron that never fires is logged with its task and does not stop the others", async () => {
    const { errors } = captureFrameworkLog();
    try {
      await onManualTime(async (time, scheduler) => {
        scheduler.reconcile(makeRegistry([{ id: "twice", cron: "0 0 1,1 * *" }, { id: "good", cron: "0 13 * * *" }]));
        expect(time.delays()).toEqual([3_600_000]);
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('"twice" will NOT be armed');
    } finally {
      __resetFrameworkLogger();
    }
  });
});

describe("createCronScheduler — failure backoff", () => {
  it("a clock that throws on the fire tick is logged and re-armed at the first backoff delay", async () => {
    const { warnings, errors } = captureFrameworkLog();
    const firstArm = makeNowSupplierForDelay(30);
    let clockWorks = true;
    const now = (): Date => {
      if (!clockWorks) throw new Error("clock exploded");
      return firstArm();
    };
    let enqueued = 0;
    const scheduler = createCronScheduler(makeMarkerStore(), {
      now,
      enqueue: async () => { enqueued += 1; },
    });
    const timers = recordTimerDelays();

    try {
      scheduler.reconcile(makeRegistry([{ id: "A" }]));
      clockWorks = false;
      await wait(80);

      expect(errors.some((e) => e.includes("timer callback failed") && e.includes('"A"'))).toBe(true);
      expect(enqueued).toBe(0);
      expect(warnings).toContainEqual(
        `[CronScheduler] backing off task "A" by ${computeBackoffMs(1)}ms (consecutive failures: 1)`,
      );
      expect(timers.delays).toContain(computeBackoffMs(1));
    } finally {
      timers.restore();
      await scheduler.stop();
      __resetFrameworkLogger();
    }
  }, 500);

  it("a failure that settles after reconcile removed the task does not re-arm it", async () => {
    const { warnings, errors } = captureFrameworkLog();
    let rejectEnqueue: (e: Error) => void = () => {};
    let enqueued = 0;
    const scheduler = createCronScheduler(makeMarkerStore(), {
      now: makeNowSupplierForDelay(30),
      enqueue: () => {
        enqueued += 1;
        return new Promise<void>((_, reject) => { rejectEnqueue = reject; });
      },
    });
    const timers = recordTimerDelays();

    try {
      scheduler.reconcile(makeRegistry([{ id: "A" }]));
      await wait(80);
      expect(enqueued).toBe(1);

      scheduler.reconcile(new Map());
      rejectEnqueue(new Error("enqueue failed after removal"));
      await wait(20);

      expect(errors.some((e) => e.includes("timer callback failed") && e.includes('"A"'))).toBe(true);
      expect(warnings.some((w) => w.includes("backing off task"))).toBe(false);
      expect(timers.delays).not.toContain(computeBackoffMs(1));
      expect(enqueued).toBe(1);
    } finally {
      timers.restore();
      await scheduler.stop();
      __resetFrameworkLogger();
    }
  }, 500);
});
