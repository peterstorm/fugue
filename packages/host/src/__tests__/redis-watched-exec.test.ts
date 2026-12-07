/**
 * The ioredis adapter's optimistic transactions retry an aborted EXEC (a
 * watched key changed, nothing committed) a bounded number of times. A key
 * that keeps changing fails as the port's typed Redis failure instead of
 * holding the connection's transaction queue forever, and the connection
 * stays usable afterwards.
 *
 * The fake client scripts EXEC: `null` (aborted) for the first `aborts`
 * rounds, then a committed reply.
 */

import { describe, expect, it } from "bun:test";
import { spendOfUnknownCall } from "@fuguejs/framework";
import type { Redis as IoRedis } from "ioredis";
import { createIoredisRedisPort, WATCHED_EXEC_ROUNDS } from "../adapters/redis-connectivity.js";
import type { RedisPort } from "../ports.js";

type ScriptedClient = {
  readonly client: IoRedis;
  /** WATCH rounds started so far. */
  readonly rounds: () => number;
  /** How many of the next EXECs abort before one commits. */
  abortNext: (aborts: number) => void;
};

/** A client whose guard keys always hold `GUARD_VALUE` and whose EXEC aborts as scripted. */
const GUARD_VALUE = "lease-1";

const scriptedClient = (): ScriptedClient => {
  let rounds = 0;
  let aborts = 0;
  const multi = () => {
    let staged = 0;
    const chain = {
      set: () => { staged += 1; return chain; },
      hset: () => { staged += 1; return chain; },
      expire: () => { staged += 1; return chain; },
      exec: async () => {
        if (aborts > 0) {
          aborts -= 1;
          return null;
        }
        return Array.from({ length: staged }, () => [null, "OK"] as const);
      },
    };
    return chain;
  };
  const client = {
    watch: async () => { rounds += 1; return "OK"; },
    unwatch: async () => "OK",
    get: async () => GUARD_VALUE,
    hget: async () => null,
    multi,
  };
  return {
    client: client as unknown as IoRedis,
    rounds: () => rounds,
    abortNext: (n) => { aborts = n; },
  };
};

const guardedWrites = (redis: RedisPort) => {
  const { setAllIfValues, setNxIfPresent, appendSpend } = redis;
  if (setAllIfValues === undefined || setNxIfPresent === undefined || appendSpend === undefined) {
    throw new Error("the ioredis port implements every transactional command");
  }
  return {
    setAllIfValues: () =>
      setAllIfValues([{ key: "guard", expectedValue: GUARD_VALUE }], [{ key: "k", value: "v", opts: { persist: true } }]),
    setNxIfPresent: () => setNxIfPresent("guard", "k", "v", { expiresInSec: 60 }),
    appendSpend: () => appendSpend({ key: "spend", delta: spendOfUnknownCall("unpriced-model"), ttlSec: 60 }),
  };
};

const OPERATIONS = ["setAllIfValues", "setNxIfPresent", "appendSpend"] as const;

describe("optimistic transactions retry an aborted EXEC a bounded number of times", () => {
  it.each(OPERATIONS)("%s: a key that keeps changing fails as a typed Redis failure after the bound", async (operation) => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(Number.MAX_SAFE_INTEGER);

    const result = await ops[operation]();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("redis-unavailable");
      if (result.error.kind === "redis-unavailable") {
        expect(result.error.operation).toContain(`each of ${WATCHED_EXEC_ROUNDS} rounds`);
      }
    }
    expect(scripted.rounds()).toBe(WATCHED_EXEC_ROUNDS);
  });

  it.each(OPERATIONS)("%s: the connection is usable after an exhausted transaction", async (operation) => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(Number.MAX_SAFE_INTEGER);
    expect((await ops[operation]()).ok).toBe(false);

    scripted.abortNext(0);
    const next = await ops[operation]();

    expect(next.ok).toBe(true);
  });

  it.each(OPERATIONS)("%s: an EXEC that commits on the last allowed round succeeds", async (operation) => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(WATCHED_EXEC_ROUNDS - 1);

    const result = await ops[operation]();

    expect(result.ok).toBe(true);
    expect(scripted.rounds()).toBe(WATCHED_EXEC_ROUNDS);
  });
});
