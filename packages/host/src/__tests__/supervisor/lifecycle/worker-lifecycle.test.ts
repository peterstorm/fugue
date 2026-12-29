/**
 * Tests for the PURE worker lifecycle ADT (worker-lifecycle.ts).
 *
 * Covers: legal transition paths (spawn, drain, crash), illegal-
 * transition REJECTION (every from→to that is not allowed returns an error),
 * the idle clock and its TTL, and property tests asserting
 * transition TOTALITY (no transition ever throws, only returns ok/err).
 */

import { describe, test, expect } from "bun:test";
import * as fc from "fast-check";
import { tid } from "../../fixtures/tenant-id.js";
import {
  requestWorker,
  workerLive,
  adoptLive,
  adoptDraining,
  touch,
  isIdle,
  beginDrain,
  drainComplete,
  crash,
  canServe,
  occupiesSlot,
  type WorkerState,
} from "../../../supervisor/lifecycle/worker-lifecycle.js";

const T = tid("acme");

const unwrap = (r: ReturnType<typeof workerLive>): WorkerState => {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.message}`);
  return r.value;
};

// ── Legal paths ────────────────────────────────────────────────────────────

describe("worker-lifecycle: lazy spawn → live", () => {
  test("requestWorker enters spawning; workerLive → live with socket", () => {
    const spawning = requestWorker(T, 1000);
    expect(spawning.phase).toBe("spawning");

    const live = unwrap(workerLive(spawning, 4242, "/run/fugue/acme.sock", 1100));
    expect(live.phase).toBe("live");
    if (live.phase === "live") {
      expect(live.pid).toBe(4242);
      expect(live.udsPath).toBe("/run/fugue/acme.sock");
      expect(live.startedAt).toBe(1100);
    }
    expect(canServe(live)).toBe(true);
  });

  test("adoptLive constructs a live worker directly (re-adoption, SC-006)", () => {
    const live = adoptLive(T, 999, "/run/fugue/acme.sock", 500, 2000);
    expect(live.phase).toBe("live");
    if (live.phase === "live") {
      expect(live.startedAt).toBe(500); // preserves original uptime
      expect(live.lastActivityAt).toBe(2000);
    }
    expect(canServe(live)).toBe(true);
  });

  test("adoptDraining re-adopts a draining worker as draining — NOT live (FR-017, SC-006)", () => {
    // A worker persisted as `draining` (SIGTERM'd to drain) that survived a
    // supervisor restart must be re-adopted as DRAINING, never resurrected as
    // `live` — otherwise `canServe` would be true and the supervisor would route
    // NEW traffic to a worker we deliberately drained.
    const draining = adoptDraining(T, 999, "/run/fugue/acme.sock", 500);
    expect(draining.phase).toBe("draining");
    if (draining.phase === "draining") {
      expect(draining.pid).toBe(999);
      expect(draining.udsPath).toBe("/run/fugue/acme.sock");
      expect(draining.drainStartedAt).toBe(500); // the persisted drain-start instant
    }
    expect(canServe(draining)).toBe(false); // NOT served new traffic
    expect(occupiesSlot(draining)).toBe(true); // still counts against the live cap
    // The drain can still complete from a re-adopted draining state (no new spawn).
    const evicted = unwrap(drainComplete(draining, 600));
    expect(evicted.phase).toBe("evicted");
    expect(occupiesSlot(evicted)).toBe(false);
  });
});

describe("worker-lifecycle: drain path (FR-017)", () => {
  test("live → draining → evicted", () => {
    const live = unwrap(workerLive(requestWorker(T, 0), 1, "/s", 10));
    const draining = unwrap(beginDrain(live, 20));
    expect(draining.phase).toBe("draining");
    expect(canServe(draining)).toBe(false); // no NEW routing to a draining worker
    expect(occupiesSlot(draining)).toBe(true); // still holds a process+socket

    const evicted = unwrap(drainComplete(draining, 30));
    expect(evicted.phase).toBe("evicted");
    expect(occupiesSlot(evicted)).toBe(false);
  });
});

describe("worker-lifecycle: crash (AD-8, FR-015)", () => {
  test("live → crashed", () => {
    const live = unwrap(workerLive(requestWorker(T, 0), 7, "/s", 10));
    const crashed = unwrap(crash(live, 137, 50)); // 137 = OOM-ish
    expect(crashed.phase).toBe("crashed");
    if (crashed.phase === "crashed") expect(crashed.exitCode).toBe(137);
    expect(occupiesSlot(crashed)).toBe(false);
  });

  test("a draining worker can still crash", () => {
    const draining = unwrap(beginDrain(unwrap(workerLive(requestWorker(T, 0), 1, "/s", 10)), 20));
    const crashed = unwrap(crash(draining, null, 25));
    expect(crashed.phase).toBe("crashed");
    if (crashed.phase === "crashed") expect(crashed.exitCode).toBe(null); // signal kill
  });
});

// ── Idle-evict (AD-7) ────────────────────────────────────────────────────────

describe("worker-lifecycle: isIdle measures from the last request", () => {
  const TTL = 900_000;

  test("a live worker is idle once the TTL has passed", () => {
    const live = unwrap(workerLive(requestWorker(T, 0), 1, "/s", 0));
    expect(isIdle(live, TTL, TTL)).toBe(true);
  });

  test("it is not before the TTL elapses", () => {
    const live = unwrap(workerLive(requestWorker(T, 0), 1, "/s", 0));
    expect(isIdle(live, TTL, TTL - 1)).toBe(false);
  });

  test("touch refreshes the idle clock, deferring eviction", () => {
    const live = unwrap(workerLive(requestWorker(T, 0), 1, "/s", 0));
    const touched = unwrap(touch(live, TTL - 1));
    // Now idle measured from TTL-1; at exactly TTL it is not yet idle.
    expect(isIdle(touched, TTL, TTL)).toBe(false);
    expect(isIdle(touched, TTL, TTL - 1 + TTL)).toBe(true);
  });
});

// ── Illegal transition rejection ──────────────────────────────────────────────

describe("worker-lifecycle: illegal transitions are rejected (not thrown)", () => {
  const spawning = requestWorker(T, 0);
  const live = unwrap(workerLive(spawning, 1, "/s", 1));
  const draining = unwrap(beginDrain(live, 2));
  const crashed = unwrap(crash(live, 1, 3));
  const evicted = unwrap(drainComplete(draining, 4));

  test("workerLive only from spawning", () => {
    expect(workerLive(live, 1, "/s", 5).ok).toBe(false);
    expect(workerLive(crashed, 1, "/s", 5).ok).toBe(false);
    expect(workerLive(evicted, 1, "/s", 5).ok).toBe(false);
  });

  test("beginDrain only from live", () => {
    expect(beginDrain(spawning, 5).ok).toBe(false);
    expect(beginDrain(draining, 5).ok).toBe(false);
    expect(beginDrain(crashed, 5).ok).toBe(false);
    expect(beginDrain(evicted, 5).ok).toBe(false);
  });

  test("drainComplete only from draining", () => {
    expect(drainComplete(spawning, 5).ok).toBe(false);
    expect(drainComplete(live, 5).ok).toBe(false);
    expect(drainComplete(crashed, 5).ok).toBe(false);
    expect(drainComplete(evicted, 5).ok).toBe(false);
  });

  test("crash only from live or draining", () => {
    expect(crash(spawning, 1, 5).ok).toBe(false);
    expect(crash(crashed, 1, 5).ok).toBe(false);
    expect(crash(evicted, 1, 5).ok).toBe(false);
  });

  test("rejection carries tenant + from/to + message", () => {
    const r = drainComplete(live, 5);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("invalid-worker-transition");
      expect(r.error.tenant).toBe(T);
      expect(r.error.from).toBe("live");
      expect(r.error.to).toBe("evicted");
      expect(r.error.message).toContain("acme");
    }
  });
});

// ── Property: transition totality ──────────────────────────────────────────────

describe("worker-lifecycle: property — transitions are total (never throw)", () => {
  // Generate an arbitrary reachable state.
  const arbState = (): fc.Arbitrary<WorkerState> =>
    fc.oneof(
      fc.record({ now: fc.nat() }).map(({ now }) => requestWorker(T, now)),
      fc
        .record({ pid: fc.nat(), at: fc.nat() })
        .map(({ pid, at }) => unwrap(workerLive(requestWorker(T, at), pid, "/s", at))),
      fc
        .record({ at: fc.nat() })
        .map(({ at }) => unwrap(beginDrain(unwrap(workerLive(requestWorker(T, at), 1, "/s", at)), at + 1))),
      fc
        .record({ at: fc.nat(), code: fc.option(fc.integer(), { nil: null }) })
        .map(({ at, code }) => unwrap(crash(unwrap(workerLive(requestWorker(T, at), 1, "/s", at)), code, at + 1))),
      fc
        .record({ at: fc.nat() })
        .map(({ at }) =>
          unwrap(drainComplete(unwrap(beginDrain(unwrap(workerLive(requestWorker(T, at), 1, "/s", at)), at + 1)), at + 2)),
        ),
    );

  test("every transition on every state returns a Result, never throws", async () => {
    await fc.assert(
      fc.property(arbState(), fc.nat(), fc.integer({ min: 1, max: 2_000_000 }), (state, now, ttl) => {
        // Calling each transition must not throw; result must be a discriminated Result.
        const results = [
          workerLive(state, 1, "/s", now),
          touch(state, now),
          beginDrain(state, now),
          drainComplete(state, now),
          crash(state, 0, now),
        ];
        for (const r of results) {
          expect(typeof r.ok).toBe("boolean");
        }
        // Queries are total too.
        expect(typeof isIdle(state, ttl, now)).toBe("boolean");
        expect(typeof canServe(state)).toBe("boolean");
        expect(typeof occupiesSlot(state)).toBe("boolean");
        return true;
      }),
      { numRuns: 500 },
    );
  });
});
