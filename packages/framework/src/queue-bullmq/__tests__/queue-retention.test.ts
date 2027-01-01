// Bounded BullMQ job retention (#230): defaults and overrides in the queue's
// defaultJobOptions, plus a real-Redis check that finished job sets stay capped.

import { describe, it, expect, afterEach } from "bun:test";
import Redis from "ioredis";
import type { QueueBackend } from "../../queue/types.js";
import {
  __defaultJobOptionsOf,
  createBullMQBackend,
  DEFAULT_REMOVE_ON_COMPLETE,
  DEFAULT_REMOVE_ON_FAIL,
} from "../adapter.js";

describe("__defaultJobOptionsOf — bounded retention defaults", () => {
  it("bounds completed and failed jobs when the caller sets no retention", () => {
    expect(__defaultJobOptionsOf(undefined)).toEqual({
      removeOnComplete: DEFAULT_REMOVE_ON_COMPLETE,
      removeOnFail: DEFAULT_REMOVE_ON_FAIL,
    });
    expect(DEFAULT_REMOVE_ON_COMPLETE).toBeGreaterThan(0);
    expect(DEFAULT_REMOVE_ON_FAIL).toBeGreaterThan(0);
  });

  it("keeps attempts and lets each retention policy be overridden", () => {
    expect(__defaultJobOptionsOf({ defaultAttempts: 6 })).toEqual({
      attempts: 6,
      removeOnComplete: DEFAULT_REMOVE_ON_COMPLETE,
      removeOnFail: DEFAULT_REMOVE_ON_FAIL,
    });
    expect(
      __defaultJobOptionsOf({
        removeOnComplete: true,
        removeOnFail: { age: 3600, count: 250 },
      }),
    ).toEqual({
      removeOnComplete: true,
      removeOnFail: { age: 3600, count: 250 },
    });
    expect(__defaultJobOptionsOf({ removeOnComplete: 12, removeOnFail: false })).toEqual({
      removeOnComplete: 12,
      removeOnFail: false,
    });
  });

  it("accepts zero as a bound and rejects fractional, negative, or non-finite values", () => {
    expect(__defaultJobOptionsOf({ removeOnComplete: 0 })).toMatchObject({ removeOnComplete: 0 });
    for (const value of [-1, 1.5, NaN, Infinity]) {
      expect(() => __defaultJobOptionsOf({ removeOnComplete: value })).toThrow(RangeError);
      expect(() => __defaultJobOptionsOf({ removeOnFail: { count: value } })).toThrow(RangeError);
      expect(() => __defaultJobOptionsOf({ removeOnFail: { age: value } })).toThrow(RangeError);
    }
  });
});

const REDIS_URL = process.env.REDIS_URL;
const redisIt = REDIS_URL === undefined ? it.skip : it;

const waitFor = async (condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe("createBullMQBackend — finished jobs stay bounded in Redis", () => {
  const opened: QueueBackend[] = [];
  const clients: Redis[] = [];

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((backend) => backend.close()));
    for (const client of clients.splice(0)) {
      const keys = await client.keys("bull:retention-test-*");
      if (keys.length > 0) await client.del(...keys);
      await client.quit();
    }
  });

  redisIt("keeps at most the configured completed and failed job counts", async () => {
    const client = new Redis(REDIS_URL!, { maxRetriesPerRequest: null, enableReadyCheck: false });
    clients.push(client);
    const queueName = `retention-test-${Date.now().toString(36)}`;
    const backend = createBullMQBackend(REDIS_URL!);
    opened.push(backend);
    const queue = backend.createQueue<string, { tag: string }>(queueName, {
      defaultAttempts: 1,
      removeOnComplete: 2,
      removeOnFail: 2,
    });
    let processed = 0;
    const worker = backend.createWorker<string, { tag: string }>(queueName, async (job) => {
      processed += 1;
      if (job.data.context.tag === "fail") throw new Error("intentional failure");
    });
    try {
      for (let i = 0; i < 5; i++) {
        await queue.enqueue(`ok-${i}`, { state: `ok-${i}`, context: { tag: "ok" } });
      }
      await waitFor(async () => processed === 5);
      await waitFor(async () => (await client.zcard(`bull:${queueName}:completed`)) === 2);

      for (let i = 0; i < 5; i++) {
        await queue.enqueue(`bad-${i}`, { state: `bad-${i}`, context: { tag: "fail" } });
      }
      await waitFor(async () => processed === 10);
      await waitFor(async () => (await client.zcard(`bull:${queueName}:failed`)) === 2);

      expect(await client.zcard(`bull:${queueName}:completed`)).toBe(2);
      expect(await client.zcard(`bull:${queueName}:failed`)).toBe(2);
      expect(processed).toBe(10);
    } finally {
      await worker.close();
    }
  }, 20_000);
});
