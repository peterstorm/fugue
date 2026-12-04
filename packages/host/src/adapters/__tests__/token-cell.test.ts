/**
 * Tests for the single-flight token cell (adapters/token-cell.ts), at its one
 * entry point `obtain`: reuse while fresh, one acquisition per key at a time,
 * no lost update between keys under any interleaving (I1), and a throwing
 * acquisition surfacing on the Result channel for every waiter.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { ok, err, type Result } from "@fuguejs/framework";
import { createTokenCell, type FreshToken } from "../token-cell.js";
import { cacheKeyFor } from "../../domain/__tests__/fixtures.js";
import { epochMsOf } from "../../domain/duration.js";

type Failure = { readonly kind: "failed"; readonly why: string };

const thrownFailure = (thrown: unknown): Failure => ({ kind: "failed", why: `threw: ${String(thrown)}` });

const fresh = (token: string, expiresInSec = 3600): Result<FreshToken<string>, Failure> =>
  ok({ token, expiresInSec, witness: `minted:${token}` });

const cellAt = (clock: { now: number }) =>
  createTokenCell<string, Failure>({ now: () => epochMsOf(clock.now), onThrow: thrownFailure });

/** A gate an acquisition awaits, so concurrent obtains are all registered before it settles. */
const gated = (): { readonly gate: Promise<void>; readonly release: () => void } => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
};

/**
 * Run `body` with an unhandledRejection listener installed, then return every
 * rejection that escaped (after a tick for stragglers).
 */
const unhandledRejectionsDuring = async (body: () => Promise<void>): Promise<readonly unknown[]> => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await body();
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return unhandled;
};

describe("TokenCell.obtain — reuse while fresh", () => {
  it("the first obtain mints (with the witness), a repeat inside the TTL reuses without acquiring", async () => {
    const clock = { now: 0 };
    const cell = cellAt(clock);
    let acquisitions = 0;
    const acquire = async () => {
      acquisitions += 1;
      return fresh(`tok-${acquisitions}`);
    };

    expect(await cell.obtain(cacheKeyFor("k"), acquire)).toEqual(
      ok({ acquisition: "minted", token: "tok-1", witness: "minted:tok-1" }),
    );
    clock.now = 1_000;
    expect(await cell.obtain(cacheKeyFor("k"), acquire)).toEqual(ok({ acquisition: "cache-reuse", token: "tok-1" }));
    expect(acquisitions).toBe(1);
  });

  it("re-acquires once the early-refresh-adjusted expiry has passed", async () => {
    const clock = { now: 0 };
    const cell = cellAt(clock);
    let acquisitions = 0;
    const acquire = async () => {
      acquisitions += 1;
      return fresh(`tok-${acquisitions}`, 1); // lifetime 1000ms → cached for 500ms
    };

    await cell.obtain(cacheKeyFor("k"), acquire);
    clock.now = 500;
    const second = await cell.obtain(cacheKeyFor("k"), acquire);
    expect(second.ok && second.value.acquisition).toBe("minted");
    expect(acquisitions).toBe(2);
  });

  it("keys are independent: a token for one key is never served for another", async () => {
    const cell = cellAt({ now: 0 });
    await cell.obtain(cacheKeyFor("a"), async () => fresh("tok-a"));
    const b = await cell.obtain(cacheKeyFor("b"), async () => fresh("tok-b"));
    expect(b.ok && b.value.token).toBe("tok-b");
  });
});

describe("TokenCell.obtain — a failed acquisition caches nothing", () => {
  it("an err is returned as-is and the next obtain acquires again", async () => {
    const cell = cellAt({ now: 0 });
    const failure: Failure = { kind: "failed", why: "denied" };
    expect(await cell.obtain(cacheKeyFor("k"), async () => err(failure))).toEqual(err(failure));
    const retry = await cell.obtain(cacheKeyFor("k"), async () => fresh("tok"));
    expect(retry.ok && retry.value.acquisition).toBe("minted");
  });

  it("a THROWING acquisition reaches every waiter as err(onThrow(...)), never as a rejection", async () => {
    const cell = cellAt({ now: 0 });
    const { gate, release } = gated();
    let acquisitions = 0;
    const acquire = async (): Promise<Result<FreshToken<string>, Failure>> => {
      acquisitions += 1;
      await gate;
      throw new Error("port contract violated");
    };

    const unhandled = await unhandledRejectionsDuring(async () => {
      const both = Promise.all([cell.obtain(cacheKeyFor("k"), acquire), cell.obtain(cacheKeyFor("k"), acquire)]);
      release();
      const expected = err(thrownFailure(new Error("port contract violated")));
      expect(await both).toEqual([expected, expected]);
      expect(acquisitions).toBe(1);
    });
    expect(unhandled).toEqual([]);
    // The failed flight was cleared: the next obtain leads a fresh acquisition.
    const retry = await cell.obtain(cacheKeyFor("k"), async () => fresh("tok"));
    expect(retry.ok && retry.value.acquisition).toBe("minted");
  });
});

describe("TokenCell.obtain — total over a throwing clock (never throws, never rejects)", () => {
  it("a clock that throws at STORE time, after acquire succeeded, reaches both concurrent waiters as err(onThrow(...)) and clears the flight", async () => {
    // The clock's second read in a lead is the store-time read: `breakAtStore`
    // arms it once acquire has succeeded, so the throw lands exactly there.
    let breakAtStore = false;
    const cell = createTokenCell<string, Failure>({
      now: () => {
        if (!breakAtStore) return epochMsOf(0);
        breakAtStore = false;
        throw new Error("clock failed at store");
      },
      onThrow: thrownFailure,
    });
    const { gate, release } = gated();
    let acquisitions = 0;
    const acquire = async (): Promise<Result<FreshToken<string>, Failure>> => {
      acquisitions += 1;
      await gate;
      breakAtStore = acquisitions === 1; // only the first, shared flight hits the broken clock
      return fresh(`tok-${acquisitions}`);
    };

    const unhandled = await unhandledRejectionsDuring(async () => {
      const both = Promise.all([cell.obtain(cacheKeyFor("k"), acquire), cell.obtain(cacheKeyFor("k"), acquire)]);
      release();
      const expected = err(thrownFailure(new Error("clock failed at store")));
      expect(await both).toEqual([expected, expected]);
      expect(acquisitions).toBe(1);
    });
    expect(unhandled).toEqual([]);
    // Nothing was cached and the failed flight was cleared: the next obtain re-acquires.
    const retry = await cell.obtain(cacheKeyFor("k"), acquire);
    expect(retry).toEqual(ok({ acquisition: "minted", token: "tok-2", witness: "minted:tok-2" }));
    expect(acquisitions).toBe(2);
  });

  it("a clock that throws at LOOKUP time yields err(onThrow(...)) without acquiring, rather than throwing", async () => {
    let clockBroken = true;
    const cell = createTokenCell<string, Failure>({
      now: () => {
        if (clockBroken) throw new Error("clock failed at lookup");
        return epochMsOf(0);
      },
      onThrow: thrownFailure,
    });
    let acquisitions = 0;
    const acquire = async (): Promise<Result<FreshToken<string>, Failure>> => {
      acquisitions += 1;
      return fresh("tok");
    };

    const obtained = (() => {
      try {
        return cell.obtain(cacheKeyFor("k"), acquire);
      } catch (thrown) {
        return Promise.reject(new Error(`obtain threw synchronously: ${String(thrown)}`));
      }
    })();
    expect(await obtained).toEqual(err(thrownFailure(new Error("clock failed at lookup"))));
    expect(acquisitions).toBe(0);
    // No flight was registered: once the clock recovers, the key acquires normally.
    clockBroken = false;
    const recovered = await cell.obtain(cacheKeyFor("k"), acquire);
    expect(recovered.ok && recovered.value.acquisition).toBe("minted");
  });
});

describe("TokenCell.obtain — single-flight and no lost update under any interleaving (SC-008, I1)", () => {
  it("for any set of concurrent obtains settling in any order: one acquisition per key, one 'minted' per key, every key cached", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.constantFrom("a", "b", "c", "d"), { minLength: 1, maxLength: 12 }),
        async (s, keys) => {
          const cell = cellAt({ now: 0 });
          const acquiredPerKey = new Map<string, number>();
          const acquireFor = (key: string) => () => {
            acquiredPerKey.set(key, (acquiredPerKey.get(key) ?? 0) + 1);
            return s.schedule(Promise.resolve(fresh(`tok-${key}`)), `acquire ${key}`);
          };

          const pending = keys.map((key) => cell.obtain(cacheKeyFor(key), acquireFor(key)));
          await s.waitAll();
          const results = await Promise.all(pending);

          const distinct = new Set(keys);
          // Single-flight: exactly one acquisition per distinct key.
          expect([...acquiredPerKey.values()].every((n) => n === 1)).toBe(true);
          expect(acquiredPerKey.size).toBe(distinct.size);
          // The audit-facing witness: one 'minted' per key, the rest reuse it.
          const minted = results.filter((r) => r.ok && r.value.acquisition === "minted");
          expect(minted.length).toBe(distinct.size);
          // Every caller got its own key's token.
          results.forEach((r, i) => expect(r.ok && r.value.token).toBe(`tok-${keys[i]}`));

          // I1: whatever order the acquisitions settled in, no store clobbered
          // another — every key is now a cache hit, with no further acquisition.
          for (const key of distinct) {
            const again = await cell.obtain(cacheKeyFor(key), acquireFor(key));
            expect(again.ok && again.value.acquisition).toBe("cache-reuse");
          }
          expect([...acquiredPerKey.values()].every((n) => n === 1)).toBe(true);
        },
      ),
    );
  });
});
