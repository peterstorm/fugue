/**
 * The ioredis adapter's transaction gate retries an aborted EXEC (a watched
 * key changed, nothing committed) a bounded number of times. A key that keeps
 * changing fails as the port's typed Redis failure instead of holding the
 * connection's transaction queue forever, and the connection stays usable
 * afterwards. A round that settles after an abort (the guard changed and the
 * write is refused) answers that result without exhausting the bound.
 *
 * The fake client scripts EXEC: `null` (aborted) for the first `aborts`
 * rounds, then a committed reply.
 */

import { describe, expect, it } from "bun:test";
import { spendOfUnknownCall } from "@fuguejs/framework";
import type { Redis as IoRedis } from "ioredis";
import { createIoredisRedisPort, WATCH_ROUNDS_EXHAUSTED, WATCHED_EXEC_ROUNDS } from "../adapters/redis-connectivity.js";
import type { RedisPort } from "../ports.js";

/** The value every guard key holds unless a round's script says otherwise. */
const GUARD_VALUE = "lease-1";

type ScriptedClient = {
  readonly client: IoRedis;
  /** WATCH rounds started so far. */
  readonly rounds: () => number;
  /** EXECs issued so far, aborted or committed. */
  readonly execs: () => number;
  /** UNWATCHes issued so far. */
  readonly unwatches: () => number;
  /** How many of the next EXECs abort before one commits. */
  abortNext: (aborts: number) => void;
  /** What the guard keys hold from round `round` on (1-based): a value, or `null` for an absent key. */
  guardFromRound: (round: number, value: string | null) => void;
};

/** A client whose guard keys hold `GUARD_VALUE` (until scripted otherwise) and whose EXEC aborts as scripted. */
const scriptedClient = (): ScriptedClient => {
  let rounds = 0;
  let execs = 0;
  let unwatches = 0;
  let aborts = 0;
  let changedGuard: { readonly round: number; readonly value: string | null } | undefined;
  const multi = () => {
    let staged = 0;
    const chain = {
      set: () => { staged += 1; return chain; },
      hset: () => { staged += 1; return chain; },
      expire: () => { staged += 1; return chain; },
      exec: async () => {
        execs += 1;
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
    unwatch: async () => { unwatches += 1; return "OK"; },
    get: async () => (changedGuard !== undefined && rounds >= changedGuard.round ? changedGuard.value : GUARD_VALUE),
    hget: async () => null,
    multi,
  };
  return {
    client: client as unknown as IoRedis,
    rounds: () => rounds,
    execs: () => execs,
    unwatches: () => unwatches,
    abortNext: (n) => { aborts = n; },
    guardFromRound: (round, value) => { changedGuard = { round, value }; },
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

for (const operation of OPERATIONS) describe(`${operation}: an aborted EXEC is retried a bounded number of times`, () => {
  it("a key that keeps changing fails as a typed Redis failure after the bound", async () => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(Number.MAX_SAFE_INTEGER);

    const result = await ops[operation]();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("redis-unavailable");
      if (result.error.kind === "redis-unavailable") {
        expect(result.error.operation).toContain(WATCH_ROUNDS_EXHAUSTED);
      }
    }
    expect(scripted.rounds()).toBe(WATCHED_EXEC_ROUNDS);
  });

  it("the connection is usable after an exhausted transaction", async () => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(Number.MAX_SAFE_INTEGER);
    expect((await ops[operation]()).ok).toBe(false);

    scripted.abortNext(0);
    const next = await ops[operation]();

    expect(next.ok).toBe(true);
  });

  it("an EXEC that commits on the last allowed round succeeds", async () => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(WATCHED_EXEC_ROUNDS - 1);

    const result = await ops[operation]();

    expect(result.ok).toBe(true);
    expect(scripted.rounds()).toBe(WATCHED_EXEC_ROUNDS);
  });
});

/** The guarded writes whose round can settle without a commit, and the guard value that makes it settle so. */
const REFUSING_GUARDS = [
  { operation: "setAllIfValues", changedTo: "lease-2", refused: false },
  { operation: "setNxIfPresent", changedTo: null, refused: "not-present" },
] as const;

for (const { operation, changedTo, refused } of REFUSING_GUARDS) describe(`${operation}: a round that settles after an aborted one`, () => {
  it("answers the refusal on the next round, UNWATCHes and stages no second EXEC", async () => {
    const scripted = scriptedClient();
    const ops = guardedWrites(createIoredisRedisPort(scripted.client));
    scripted.abortNext(1);
    scripted.guardFromRound(2, changedTo);

    const result = await ops[operation]();

    expect(result).toEqual({ ok: true, value: refused });
    expect(scripted.rounds()).toBe(2);
    expect(scripted.execs()).toBe(1);
    expect(scripted.unwatches()).toBe(1);
  });
});
