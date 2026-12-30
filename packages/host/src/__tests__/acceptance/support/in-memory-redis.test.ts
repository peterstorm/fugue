/**
 * Self-test of the in-memory Redis (TTL expiry on read, each guarded write's true
 * and false arms, setAllIfValues all or none, hash expiry) and of the observed
 * Redis seam with its one-shot fault.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createClockControl } from "./clock-control.js";
import { createInMemoryRedis, observeRedis, oneShotFault } from "./in-memory-redis.js";
import type { RedisCall } from "./in-memory-redis.js";
import { unwrap } from "./parse.js";
import { durationOfMs, epochMsOf } from "../../../domain/duration.js";

describe("observeRedis", () => {
  test("every method call passes through the interceptor in order with the inner port's own result; a one-shot fault fires once, on its first match", async () => {
    const storage = createInMemoryRedis();
    const calls: RedisCall[] = [];
    const eviction = oneShotFault<string>();
    const redis = observeRedis(storage.redis, async (call, proceed) => {
      calls.push(call);
      const target = call.method === "get" ? eviction.fire((key) => call.args[0] === key) : undefined;
      if (target !== undefined) unwrap(await storage.redis.del(target), "evict");
      return proceed();
    });

    unwrap(await redis.set("k", "v"), "set");
    eviction.arm("k");
    expect(unwrap(await redis.get("other"), "get other")).toBeNull();
    expect(unwrap(await redis.get("k"), "get k")).toBeNull();
    unwrap(await redis.set("k", "v2"), "set again");
    expect(unwrap(await redis.get("k"), "get k again")).toBe("v2");
    expect(calls.map((c) => [c.method, c.args[0]])).toEqual([
      ["set", "k"],
      ["get", "other"],
      ["get", "k"],
      ["set", "k"],
      ["get", "k"],
    ]);
  });
});

describe("createInMemoryRedis", () => {
  const T0 = epochMsOf(Date.UTC(2026, 0, 1));
  const clock = createClockControl();
  beforeEach(() => clock.set(T0));
  afterEach(() => clock.restore());

  test("a string key expires after its TTL: get answers null, entries and scan omit it, ttlSecOf answers undefined", async () => {
    const { redis, entries, ttlSecOf } = createInMemoryRedis();
    unwrap(await redis.set("k:ttl", "v", { expiresInSec: 10 }), "set ttl");
    unwrap(await redis.set("k:forever", "w"), "set forever");
    expect(ttlSecOf("k:ttl")).toBe(10);
    expect(ttlSecOf("k:forever")).toBeUndefined();
    expect(ttlSecOf("k:absent")).toBeUndefined();

    clock.advance(durationOfMs(9_999));
    expect(unwrap(await redis.get("k:ttl"), "get before expiry")).toBe("v");

    clock.advance(durationOfMs(1));
    expect(unwrap(await redis.get("k:ttl"), "get at expiry")).toBeNull();
    expect(entries("k:")).toEqual([{ key: "k:forever", value: "w" }]);
    expect(unwrap(await redis.scan("k:*"), "scan").keys).toEqual(["k:forever"]);
    expect(ttlSecOf("k:ttl")).toBeUndefined();
    expect(unwrap(await redis.get("k:forever"), "get forever")).toBe("w");
  });

  test("ttlSecOf rounds the remaining milliseconds to the nearest second, as Redis's TTL does", async () => {
    const { redis, ttlSecOf } = createInMemoryRedis();
    unwrap(await redis.set("g", "on"), "guard");
    unwrap(await redis.setIfValue("g", "on", "k:1400", "x", { expiresInMs: 1_400 }), "1400ms");
    unwrap(await redis.setIfValue("g", "on", "k:1600", "x", { expiresInMs: 1_600 }), "1600ms");
    expect(ttlSecOf("k:1400")).toBe(1);
    expect(ttlSecOf("k:1600")).toBe(2);
    clock.advance(durationOfMs(700));
    expect(ttlSecOf("k:1400")).toBe(1);
    expect(ttlSecOf("k:1600")).toBe(1);
  });

  test("setNx writes an absent or expired key, with its TTL, and refuses a live one, leaving it unchanged", async () => {
    const { redis, ttlSecOf } = createInMemoryRedis();
    expect(unwrap(await redis.setNx("lock", "a", { expiresInSec: 5 }), "first setNx")).toBe(true);
    expect(ttlSecOf("lock")).toBe(5);
    expect(unwrap(await redis.setNx("lock", "b", { expiresInSec: 50 }), "second setNx")).toBe(false);
    expect(unwrap(await redis.get("lock"), "get held")).toBe("a");
    expect(ttlSecOf("lock")).toBe(5);

    clock.advance(durationOfMs(5_000));
    expect(unwrap(await redis.setNx("lock", "c"), "setNx after expiry")).toBe(true);
    expect(unwrap(await redis.get("lock"), "get retaken")).toBe("c");
    expect(ttlSecOf("lock")).toBeUndefined();
  });

  test("compareAndDelete deletes only a live key holding the expected value", async () => {
    const { redis } = createInMemoryRedis();
    unwrap(await redis.set("lease", "mine", { expiresInSec: 5 }), "set lease");
    expect(unwrap(await redis.compareAndDelete("lease", "theirs"), "mismatch")).toBe(false);
    expect(unwrap(await redis.get("lease"), "kept")).toBe("mine");
    expect(unwrap(await redis.compareAndDelete("absent", "mine"), "absent")).toBe(false);
    expect(unwrap(await redis.compareAndDelete("lease", "mine"), "match")).toBe(true);
    expect(unwrap(await redis.get("lease"), "deleted")).toBeNull();

    unwrap(await redis.set("lease", "mine", { expiresInSec: 1 }), "set short lease");
    clock.advance(durationOfMs(1_000));
    expect(unwrap(await redis.compareAndDelete("lease", "mine"), "expired")).toBe(false);
  });

  test("compareAndExpire renews only a live key holding the expected value", async () => {
    const { redis, ttlSecOf } = createInMemoryRedis();
    unwrap(await redis.set("lease", "mine", { expiresInSec: 5 }), "set lease");
    expect(unwrap(await redis.compareAndExpire("lease", "theirs", 60), "mismatch")).toBe(false);
    expect(ttlSecOf("lease")).toBe(5);
    expect(unwrap(await redis.compareAndExpire("lease", "mine", 60), "match")).toBe(true);
    expect(ttlSecOf("lease")).toBe(60);
    expect(unwrap(await redis.get("lease"), "value kept")).toBe("mine");

    clock.advance(durationOfMs(60_000));
    expect(unwrap(await redis.compareAndExpire("lease", "mine", 60), "expired")).toBe(false);
    expect(unwrap(await redis.get("lease"), "stays expired")).toBeNull();
  });

  test("setIfValue writes the key, with its expiry, only while the guard holds the expected value", async () => {
    const { redis, ttlSecOf } = createInMemoryRedis();
    unwrap(await redis.set("guard", "token-1"), "set guard");
    expect(unwrap(await redis.setIfValue("guard", "token-2", "k", "v", { expiresInSec: 30 }), "mismatch")).toBe(false);
    expect(unwrap(await redis.get("k"), "not written")).toBeNull();
    expect(unwrap(await redis.setIfValue("absent", "token-1", "k", "v", { expiresInSec: 30 }), "absent guard")).toBe(false);
    expect(unwrap(await redis.get("k"), "still not written")).toBeNull();
    expect(unwrap(await redis.setIfValue("guard", "token-1", "k", "v", { expiresInSec: 30 }), "match")).toBe(true);
    expect(unwrap(await redis.get("k"), "written")).toBe("v");
    expect(ttlSecOf("k")).toBe(30);
  });

  test("setAllIfValues is all or none: one failing guard writes nothing, every guard holding writes everything, each with its own expiry", async () => {
    const { redis, ttlSecOf } = createInMemoryRedis();
    unwrap(await redis.set("g1", "a"), "g1");
    unwrap(await redis.set("g2", "b"), "g2");
    unwrap(await redis.set("w1", "old"), "w1 before");
    const writes = [
      { key: "w1", value: "new-1", opts: { expiresInSec: 10 } },
      { key: "w2", value: "new-2", opts: { expiresInMs: 20_000 } },
    ] as const;

    for (const failing of [
      [{ key: "g1", expectedValue: "a" }, { key: "g2", expectedValue: "not-b" }],
      [{ key: "g1", expectedValue: "not-a" }, { key: "g2", expectedValue: "b" }],
      [{ key: "g1", expectedValue: "a" }, { key: "absent", expectedValue: "b" }],
    ] as const) {
      expect(unwrap(await redis.setAllIfValues(failing, writes), "a guard fails")).toBe(false);
      expect(unwrap(await redis.get("w1"), "w1 untouched")).toBe("old");
      expect(ttlSecOf("w1")).toBeUndefined();
      expect(unwrap(await redis.get("w2"), "w2 unwritten")).toBeNull();
    }

    const holding = [{ key: "g1", expectedValue: "a" }, { key: "g2", expectedValue: "b" }] as const;
    expect(unwrap(await redis.setAllIfValues(holding, writes), "every guard holds")).toBe(true);
    expect(unwrap(await redis.get("w1"), "w1 written")).toBe("new-1");
    expect(unwrap(await redis.get("w2"), "w2 written")).toBe("new-2");
    expect(ttlSecOf("w1")).toBe(10);
    expect(ttlSecOf("w2")).toBe(20);

    clock.advance(durationOfMs(1_000));
    unwrap(await redis.set("g2", "b-expiring", { expiresInSec: 1 }), "g2 expiring");
    clock.advance(durationOfMs(1_000));
    const afterExpiry = [{ key: "g1", expectedValue: "a" }, { key: "g2", expectedValue: "b-expiring" }] as const;
    expect(unwrap(await redis.setAllIfValues(afterExpiry, [{ key: "w3", value: "x", opts: { expiresInSec: 5 } }]), "expired guard")).toBe(false);
    expect(unwrap(await redis.get("w3"), "w3 unwritten")).toBeNull();
  });

  test("setNxIfPresent answers not-present without the guard, exists over a live key, created otherwise", async () => {
    const { redis, ttlSecOf } = createInMemoryRedis();
    expect(unwrap(await redis.setNxIfPresent("gate", "k", "v", { expiresInSec: 10 }), "no gate")).toBe("not-present");
    expect(unwrap(await redis.get("k"), "not written")).toBeNull();

    unwrap(await redis.set("gate", "open"), "open gate");
    expect(unwrap(await redis.setNxIfPresent("gate", "k", "v", { expiresInSec: 10, guardIn: ["shut"] }), "another value")).toBe("not-present");
    expect(unwrap(await redis.setNxIfPresent("gate", "k", "v", { expiresInSec: 10, guardIn: ["shut", "open"] }), "created")).toBe("created");
    expect(unwrap(await redis.get("k"), "written")).toBe("v");
    expect(ttlSecOf("k")).toBe(10);
    expect(unwrap(await redis.setNxIfPresent("gate", "k", "other", { expiresInSec: 99 }), "exists")).toBe("exists");
    expect(unwrap(await redis.get("k"), "kept")).toBe("v");
    expect(ttlSecOf("k")).toBe(10);

    clock.advance(durationOfMs(10_000));
    expect(unwrap(await redis.setNxIfPresent("gate", "k", "again", { expiresInSec: 10 }), "created after expiry")).toBe("created");
  });

  test("a hash expires after its TTL, and a later hSet starts an empty hash with no TTL, as Redis does", async () => {
    const { redis } = createInMemoryRedis();
    unwrap(await redis.hSet("h", "old", "1", { expiresInSec: 10 }), "hSet with ttl");
    unwrap(await redis.hSet("h", "kept", "2"), "hSet keeps ttl");
    expect(unwrap(await redis.hGetAll("h"), "live hash")).toEqual({ old: "1", kept: "2" });

    clock.advance(durationOfMs(10_000));
    expect(unwrap(await redis.hGetAll("h"), "expired hash")).toEqual({});

    unwrap(await redis.hSet("h", "a", "1", { expiresInSec: 10 }), "rewrite");
    clock.advance(durationOfMs(10_000));
    unwrap(await redis.hSet("h", "fresh", "3"), "hSet over an expired hash");
    expect(unwrap(await redis.hGetAll("h"), "only the new field")).toEqual({ fresh: "3" });
    clock.advance(durationOfMs(3_600_000));
    expect(unwrap(await redis.hGetAll("h"), "no TTL carried over")).toEqual({ fresh: "3" });
  });

  test("del removes strings, hashes and sets, counting only the keys that existed", async () => {
    const { redis } = createInMemoryRedis();
    unwrap(await redis.set("s", "v"), "string");
    unwrap(await redis.hSet("h", "f", "v"), "hash");
    unwrap(await redis.sAdd("set", "m"), "set");
    expect(unwrap(await redis.del("s", "h", "set", "absent"), "del")).toBe(3);
    expect(unwrap(await redis.get("s"), "string gone")).toBeNull();
    expect(unwrap(await redis.hGetAll("h"), "hash gone")).toEqual({});
    expect(unwrap(await redis.sMembers("set"), "set gone")).toEqual([]);
  });
});
