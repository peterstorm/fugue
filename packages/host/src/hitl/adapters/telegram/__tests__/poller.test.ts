/** Receiving presses (ADR-0138): what is acknowledged, who polls, and how it waits when something is away. */

import { describe, expect, it, test } from "bun:test";
import * as fc from "fast-check";
import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { createMemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import { durationOfMs } from "../../../../domain/duration.js";
import type { HostError } from "../../../../domain/host-error.js";
import type { LogPort } from "../../../../ports.js";
import { tenantOf } from "../../bot/__tests__/fixtures/review-cards.js";
import type { PollLeasePort, TelegramApi, TelegramFailure, TelegramUpdate } from "../ports.js";
import type { PressResult } from "../press-handler.js";
import { backoffMsOf, startTelegramPoller } from "../poller.js";
import { createRedisPollLease, POLL_LEASE_SEC } from "../stores.js";

const DOWN: HostError = { kind: "redis-unavailable", operation: "test" };
const FREE: PollLeasePort = { hold: async () => ok(true), release: async () => ok(undefined) };

/** A bot's updates as Telegram keeps them: each until a later one is asked for. An empty poll stays open until stopped. */
const telegramHolding = (ids: readonly number[]) => {
  let held = [...ids];
  const asked: (number | undefined)[] = [];
  const answers: TelegramFailure[] = [];
  const getUpdates: TelegramApi["getUpdates"] = async (from, stop): Promise<Result<readonly TelegramUpdate[], TelegramFailure>> => {
    asked.push(from);
    const failure = answers.shift();
    if (failure !== undefined) return err(failure);
    if (from !== undefined) held = held.filter((id) => id >= from);
    if (held.length > 0) return ok(held.map((updateId) => ({ updateId, press: {} })));
    if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve()));
    return err({ kind: "unreachable", cause: "AbortError" });
  };
  return { api: { getUpdates }, asked, answers, held: () => held, receive: (id: number) => { held = [...held, id]; } };
};

const until = async (reached: () => boolean): Promise<void> => {
  for (let i = 0; i < 2_000 && !reached(); i += 1) await Bun.sleep(1);
  if (!reached()) throw new Error("never reached");
};

const polling = (telegram: ReturnType<typeof telegramHolding>, results: (id: number, nth: number) => PressResult | Promise<PressResult> = () => "handled", lease: PollLeasePort = FREE) => {
  const handled: number[] = [];
  const pauses: number[] = [];
  const errors: { readonly message: string; readonly data?: Readonly<Record<string, unknown>> | undefined }[] = [];
  const logger: LogPort = { info: () => {}, warn: () => {}, error: (message, data) => { errors.push({ message, data }); } };
  const poller = startTelegramPoller({
    api: telegram.api,
    lease,
    logger,
    handle: async ({ updateId }) => {
      handled.push(updateId);
      return results(updateId, handled.filter((id) => id === updateId).length);
    },
    pause: async (ms) => { pauses.push(ms); await Bun.sleep(0); },
  });
  return { poller, handled, pauses, errors };
};

describe("acknowledging", () => {
  it("handles presses in order, and asks for the next only once all are done", async () => {
    const telegram = telegramHolding([5, 6]);
    const { poller, handled } = polling(telegram);
    await until(() => telegram.held().length === 0);
    await poller.stop();
    expect(handled).toEqual([5, 6]);
    expect(telegram.asked.slice(0, 2)).toEqual([undefined, 7]);
  });

  it("a press Redis was away for is sent again, with those behind it, and none before it", async () => {
    const telegram = telegramHolding([5, 6, 7]);
    const { poller, handled, pauses } = polling(telegram, (id, nth) => (id === 6 && nth < 3 ? "retry" : "handled"));
    await until(() => telegram.held().length === 0);
    await poller.stop();
    expect(handled).toEqual([5, 6, 6, 6, 7]);
    expect(pauses).toEqual([1_000, 2_000]);
  });

  it("a host told to stop finishes the press at work and leaves the rest to Telegram", async () => {
    const telegram = telegramHolding([5, 6]);
    let finish = (): void => {};
    const working = new Promise<PressResult>((resolve) => { finish = () => resolve("handled"); });
    const { poller, handled } = polling(telegram, () => working);
    await until(() => handled.length === 1);
    const stopped = poller.stop();
    finish();
    await stopped;
    expect(handled).toEqual([5]);
    expect(telegram.held()).toEqual([5, 6]);
  });

  test("whichever presses fail and how often, each is handled to the end once, in order", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }), async (failuresOf) => {
      const telegram = telegramHolding(failuresOf.map((_, id) => id));
      const done: number[] = [];
      const { poller } = polling(telegram, (id, nth) => {
        if (nth <= (failuresOf[id] ?? 0)) return "retry";
        done.push(id);
        return "handled";
      });
      await until(() => telegram.held().length === 0);
      await poller.stop();
      expect(done).toEqual(failuresOf.map((_, id) => id));
    }), { numRuns: 25 });
  });
});

describe("when Telegram or Redis is away", () => {
  it("waits longer each time, as long as Telegram asks, and says what is wrong", async () => {
    const telegram = telegramHolding([]);
    telegram.answers.push(
      { kind: "unreachable", cause: "ConnectionRefused" },
      { kind: "refused", status: 429, description: "Too Many Requests", retryAfter: durationOfMs(30_000) },
      { kind: "refused", status: 409, description: "Conflict: terminated by other getUpdates request" },
    );
    const { poller, pauses, errors } = polling(telegram);
    await until(() => telegram.asked.length === 4);
    await poller.stop();
    expect(pauses).toEqual([1_000, 30_000, 4_000]);
    const message = "hitl/telegram: presses are not being received";
    expect(errors).toEqual([
      { message, data: { error: "Telegram did not answer (ConnectionRefused)" } },
      { message, data: { error: "Telegram refused: HTTP 429, Too Many Requests" } },
      { message, data: { error: "Telegram refused: HTTP 409, Conflict: terminated by other getUpdates request" } },
    ]);
  });

  it("starts over at the shortest wait after one poll that worked", async () => {
    const telegram = telegramHolding([]);
    const away: TelegramFailure = { kind: "unreachable", cause: "ConnectionRefused" };
    const answers: Result<readonly TelegramUpdate[], TelegramFailure>[] = [err(away), ok([]), err(away)];
    const { poller, pauses } = polling({ ...telegram, api: { getUpdates: async (from, stop) => answers.shift() ?? telegram.api.getUpdates(from, stop) } });
    await until(() => telegram.asked.length === 1);
    await poller.stop();
    expect(pauses).toEqual([1_000, 1_000]);
  });

  it("a wait of its own ends when the host stops", async () => {
    const telegram = telegramHolding([]);
    telegram.answers.push({ kind: "refused", status: 429, description: "Too Many Requests", retryAfter: durationOfMs(60_000) });
    const poller = startTelegramPoller({ api: telegram.api, lease: FREE, handle: async () => "handled" });
    await until(() => telegram.asked.length === 1);
    await Bun.sleep(5);
    const from = performance.now();
    await poller.stop();
    expect(performance.now() - from).toBeLessThan(1_000);
    expect(telegram.asked).toHaveLength(1);
  });

  it("asks Telegram nothing while the lease cannot be read, and goes on when a port throws", async () => {
    const telegram = telegramHolding([5]);
    let turns = 0;
    const lease: PollLeasePort = {
      ...FREE,
      hold: async () => {
        turns += 1;
        if (turns === 1) return err(DOWN);
        if (turns === 2) throw new Error("boom");
        return ok(true);
      },
    };
    const { poller, handled, pauses, errors } = polling(telegram, () => "handled", lease);
    await until(() => telegram.held().length === 0);
    await poller.stop();
    expect(pauses).toEqual([1_000, 2_000]);
    expect(handled).toEqual([5]);
    expect(errors).toMatchObject([
      { message: "hitl/telegram: presses are not being received — the polling lease could not be read" },
      { message: "hitl/telegram: polling failed", data: { error: "boom" } },
    ]);
  });

  it("a lease that cannot be read between two presses leaves the second to be sent again", async () => {
    const telegram = telegramHolding([5, 6]);
    let turns = 0;
    // Read for the poll and the first press, then once not.
    const lease: PollLeasePort = { ...FREE, hold: async () => { turns += 1; return turns === 3 ? err(DOWN) : ok(true); } };
    const { poller, handled } = polling(telegram, () => "handled", lease);
    await until(() => telegram.held().length === 0);
    await poller.stop();
    expect(handled).toEqual([5, 6]);
    expect(telegram.asked.slice(0, 3)).toEqual([undefined, 6, 7]);
  });

  test("the wait never falls short of what was asked, nor passes a minute unasked", async () => {
    await fc.assert(fc.property(fc.integer({ min: 1, max: 5_000 }), fc.nat({ max: 600_000 }), (failures, asked) => {
      expect(backoffMsOf(failures, asked)).toBeGreaterThanOrEqual(asked);
      expect(backoffMsOf(failures)).toBeWithin(1_000, 60_001);
      expect(backoffMsOf(failures + 1)).toBeGreaterThanOrEqual(backoffMsOf(failures));
    }));
  });
});

describe("two hosts, one bot", () => {
  const leases = (now: () => number = () => 0) => {
    const redis = createMemoryRedis({ now });
    const leaseOf = (holder: string) => createRedisPollLease(redis.port, tenantOf("tenant-a"), holder);
    return { redis, a: leaseOf("a"), b: leaseOf("b") };
  };

  it("one polls; the other takes over when it stops, and handles what was left", async () => {
    const { a, b } = leases();
    const telegram = telegramHolding([]);
    const first = polling(telegram, undefined, a);
    await until(() => telegram.asked.length === 1);
    const second = polling(telegram, undefined, b);
    await until(() => second.pauses.length > 3);
    expect(telegram.asked).toHaveLength(1);
    expect(new Set(second.pauses)).toEqual(new Set([5_000]));

    telegram.receive(5);
    await first.poller.stop();
    await until(() => telegram.held().length === 0);
    await second.poller.stop();
    expect([first.handled, second.handled]).toEqual([[], [5]]);
  });

  it("a killed host's turn ends with its lease, and no one but the holder can renew or end it", async () => {
    let now = 0;
    const { redis, a, b } = leases(() => now);
    expect(await a.hold()).toEqual(ok(true));
    expect(await b.hold()).toEqual(ok(false));
    await b.release();
    now = (POLL_LEASE_SEC - 1) * 1_000;
    expect(await a.hold()).toEqual(ok(true));
    expect(redis.ttlSecOf("fugue:tenant-a:hitl:telegram:poller")).toBe(POLL_LEASE_SEC);
    now += POLL_LEASE_SEC * 1_000;
    expect(await b.hold()).toEqual(ok(true));
    expect(await a.hold()).toEqual(ok(false));
  });

  it("a host that lost its turn in the middle handles nothing more, and later starts from what Telegram still holds", async () => {
    const telegram = telegramHolding([5, 6]);
    let turns = 0;
    // Held for the poll and the first press, then lost, then won back.
    const lease: PollLeasePort = { ...FREE, hold: async () => { turns += 1; return ok(turns !== 3); } };
    const { poller, handled } = polling(telegram, () => "handled", lease);
    await until(() => telegram.held().length === 0);
    await poller.stop();
    expect(telegram.asked.slice(0, 2)).toEqual([undefined, undefined]);
    expect(handled).toEqual([5, 5, 6]);
  });
});
