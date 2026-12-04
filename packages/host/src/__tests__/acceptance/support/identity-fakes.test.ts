/**
 * Self-test of the identity fakes every acceptance world shares: the one Entra
 * token endpoint (its grant classification, what each issue records, its
 * refusal of a refresh credential it never issued, tagged and bare values, its
 * read-only issued store), the in-memory Redis (TTL expiry on read, each
 * guarded write's true and false arms, setAllIfValues all or none, hash
 * expiry), the in-process queue backend (its delivery failures kept and
 * reported at close), the JWT signer's alias kids, the observed Redis seam with
 * its one-shot fault, and the LogPort audit sink with its tagged-record reader.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SignJWT, createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { createInMemoryBackend } from "@fuguejs/framework";
import type { QueueBackend } from "@fuguejs/framework";
import {
  ON_BEHALF_OF_GRANT,
  auditPayloadTagged,
  classifyEntraGrant,
  createCapturingAuditSink,
  createClockControl,
  createInMemoryRedis,
  createInProcessQueueBackend,
  createIssuedTokens,
  createJwtSigner,
  entraTokenAnswer,
  issuedOfKind,
  observeRedis,
  oneShotFault,
} from "./identity-fakes.js";
import type { CapturedFormPost, IssuedToken, RedisCall } from "./identity-fakes.js";
import { createCredentialLedger } from "./credential-sentinel.js";
import { isRecord, unwrap } from "./parse.js";
import { durationOfMs, epochMsOf } from "../../../domain/duration.js";

const ENDPOINT = "https://login.microsoftonline.com/tenant/oauth2/v2.0/token";

const post = (form: Readonly<Record<string, string>>): CapturedFormPost => ({ url: ENDPOINT, form });

/** An unsigned JWT-shaped user assertion naming `oid`: the endpoint reads its oid claim and never verifies it. */
const userAssertion = (oid: string): Promise<string> =>
  new SignJWT({ oid }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("self-test-key-of-thirty-two-bytes"));

const issuedValue = (json: unknown, field: "access_token" | "refresh_token"): string => {
  const value = isRecord(json) ? json[field] : undefined;
  if (typeof value !== "string") throw new Error(`the answer carries no ${field}`);
  return value;
};

describe("entraTokenAnswer", () => {
  test("classifies each grant once: T1 with fmi_path, app without, on-behalf-of, refresh; anything else is not a grant", () => {
    expect(classifyEntraGrant({ grant_type: "client_credentials", client_id: "bp", fmi_path: "agent" })).toEqual({ grant: "t1", client: "bp", fmiPath: "agent" });
    expect(classifyEntraGrant({ grant_type: "client_credentials", client_id: "agent", scope: "s" })).toEqual({ grant: "app", client: "agent", scope: "s" });
    expect(classifyEntraGrant({ grant_type: ON_BEHALF_OF_GRANT, requested_token_use: "on_behalf_of", client_id: "agent", assertion: "a" })).toEqual({
      grant: "on-behalf-of",
      client: "agent",
      scope: undefined,
      assertion: "a",
    });
    expect(classifyEntraGrant({ grant_type: "refresh_token", client_id: "agent", refresh_token: "r" })).toEqual({
      grant: "refresh",
      client: "agent",
      scope: undefined,
      refreshToken: "r",
    });
    expect(classifyEntraGrant({ grant_type: ON_BEHALF_OF_GRANT, client_id: "agent" })).toBeUndefined();
    expect(classifyEntraGrant({ grant_type: "password" })).toBeUndefined();
  });

  test("tagged (the default): each issue a distinct value recorded in the ledger and the issued store under exactly what it was issued for", async () => {
    const ledger = createCredentialLedger();
    const issued = createIssuedTokens();
    const answer = entraTokenAnswer(ledger, issued);
    const assertion = await userAssertion("user-oid");

    const t1 = issuedValue(answer(post({ grant_type: "client_credentials", client_id: "bp", fmi_path: "agent" })).json, "access_token");
    const app = issuedValue(answer(post({ grant_type: "client_credentials", client_id: "agent", scope: "graph" })).json, "access_token");
    const obo = answer(post({ grant_type: ON_BEHALF_OF_GRANT, requested_token_use: "on_behalf_of", client_id: "agent", assertion, scope: "graph" })).json;
    const refresh = issuedValue(obo, "refresh_token");
    const redeemed = answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: refresh, scope: "graph" })).json;

    expect(issued.get(t1)).toEqual({ grant: "client_credentials", kind: "t1-token", value: t1, client: "bp", fmiPath: "agent" });
    expect(issued.get(app)).toEqual({ grant: "client_credentials", kind: "entra-app-access-token", value: app, client: "agent", scope: "graph" });
    expect(issued.get(issuedValue(obo, "access_token"))).toMatchObject({ grant: "on-behalf-of", kind: "obo-access-token", oid: "user-oid", assertion });
    expect(issued.get(refresh)).toMatchObject({ grant: "on-behalf-of", kind: "refresh-token", oid: "user-oid", assertion });
    expect(issued.get(issuedValue(redeemed, "access_token"))).toMatchObject({ grant: "refresh", kind: "obo-access-token", oid: "user-oid" });
    expect(issued.get(issuedValue(redeemed, "refresh_token"))).toMatchObject({ grant: "refresh", kind: "redeem-refresh-token", oid: "user-oid" });

    const values = [...issued.keys()];
    expect(new Set(values).size).toBe(6);
    for (const token of issued.values()) {
      expect(token.value).not.toBe(ledger.sentinels[token.kind]);
      expect(token.value.startsWith(`${ledger.sentinels[token.kind]}.`)).toBe(true);
      expect(ledger.needles()).toContainEqual({ kind: token.kind, value: token.value });
    }
    expect(issuedOfKind({ issued }, "refresh-token").map((t) => t.value)).toEqual([refresh]);
  });

  test("a refresh presenting anything but a refresh credential this endpoint issued is refused invalid_grant (AADSTS70000) and issues nothing", () => {
    const ledger = createCredentialLedger();
    const issued = createIssuedTokens();
    const answer = entraTokenAnswer(ledger, issued);
    const app = issuedValue(answer(post({ grant_type: "client_credentials", client_id: "agent" })).json, "access_token");
    const before = issued.size;

    for (const presented of ["never-issued", ledger.sentinels["refresh-token"], app]) {
      const refused = answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: presented }));
      expect(refused.status).toBe(400);
      expect(refused.json).toMatchObject({ error: "invalid_grant", error_codes: [70000] });
    }
    expect(issued.size).toBe(before);
  });

  test("the issued store is read-only to every consumer: only the endpoint records an issue", () => {
    const issued = createIssuedTokens();
    // @ts-expect-error IssuedTokens is a ReadonlyMap: a consumer cannot hold it as a writable Map.
    const writable: Map<string, IssuedToken> = issued;
    expect(writable.size).toBe(0);
    entraTokenAnswer(createCredentialLedger(), issued)(post({ grant_type: "client_credentials", client_id: "agent" }));
    expect(issued.size).toBe(1);
  });

  test("bare (opt-in): the same grants and contract, each issue the kind's bare sentinel", async () => {
    const ledger = createCredentialLedger();
    const issued = createIssuedTokens();
    const answer = entraTokenAnswer(ledger, issued, "bare");
    const assertion = await userAssertion("user-oid");

    expect(issuedValue(answer(post({ grant_type: "client_credentials", client_id: "bp", fmi_path: "agent" })).json, "access_token")).toBe(
      ledger.sentinels["t1-token"],
    );
    const obo = answer(post({ grant_type: ON_BEHALF_OF_GRANT, requested_token_use: "on_behalf_of", client_id: "agent", assertion })).json;
    expect(issuedValue(obo, "refresh_token")).toBe(ledger.sentinels["refresh-token"]);
    const redeemed = answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: ledger.sentinels["refresh-token"] })).json;
    expect(issuedValue(redeemed, "refresh_token")).toBe(ledger.sentinels["redeem-refresh-token"]);
    expect(answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: "never-issued" })).status).toBe(400);
    // Bare values are the sentinels themselves: the ledger scans for nothing beyond them.
    expect(ledger.needles()).toHaveLength(Object.keys(ledger.sentinels).length);
  });
});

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
    expect(unwrap(await redis.setNxIfPresent("gate", "k", "v", { expiresInSec: 10 }), "created")).toBe("created");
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

describe("createInProcessQueueBackend", () => {
  type Job = { readonly id: string };
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  test("an enqueued job reaches the started worker after the producer's call returns, not during it", async () => {
    const backend = createInProcessQueueBackend();
    const delivered: string[] = [];
    let deliver: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    backend.createWorker<Job, Job>("q", async (job) => {
      delivered.push(job.data.state.id);
      deliver();
    });
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("job-1", { state: { id: "job-1" }, context: { id: "ctx" } });
    expect(delivered).toEqual([]);
    await reached;
    expect(delivered).toEqual(["job-1"]);
    await backend.close();
  });

  test("a delayed enqueue is not delivered before its delay", async () => {
    const backend = createInProcessQueueBackend();
    const delivered: string[] = [];
    backend.createWorker<Job, Job>("q", async (job) => {
      delivered.push(job.data.state.id);
    });
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("late", { state: { id: "late" }, context: { id: "ctx" } }, { delayMs: 80 });
    await wait(20);
    expect(delivered).toEqual([]);
    await wait(120);
    expect(delivered).toEqual(["late"]);
    await backend.close();
  });

  test("closing the backend cancels every pending drain", async () => {
    const backend = createInProcessQueueBackend();
    const delivered: string[] = [];
    backend.createWorker<Job, Job>("q", async (job) => {
      delivered.push(job.data.state.id);
    });
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("cancelled", { state: { id: "cancelled" }, context: { id: "ctx" } }, { delayMs: 20 });
    await backend.close();
    await wait(60);
    expect(delivered).toEqual([]);
  });

  test("one queue's drains run one after another, so the worker's concurrency is never multiplied", async () => {
    const backend = createInProcessQueueBackend();
    let inFlight = 0;
    let maxInFlight = 0;
    const done: string[] = [];
    backend.createWorker<Job, Job>(
      "q",
      async (job) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await wait(15);
        inFlight -= 1;
        done.push(job.data.state.id);
      },
      { concurrency: 1 },
    );
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("a", { state: { id: "a" }, context: { id: "ctx" } });
    await wait(5);
    await queue.enqueue("b", { state: { id: "b" }, context: { id: "ctx" } });
    await queue.enqueue("c", { state: { id: "c" }, context: { id: "ctx" } });
    await wait(120);
    expect(done).toEqual(["a", "b", "c"]);
    expect(maxInFlight).toBe(1);
    await backend.close();
  });

  /** An inner backend whose every drain rejects with `failure`; its workers are the framework's in-memory ones. */
  const failingDrains = (failure: Error): QueueBackend => {
    const workers = createInMemoryBackend();
    return {
      createQueue: () => ({ enqueue: async () => undefined, drain: () => Promise.reject(failure), close: async () => undefined }),
      createWorker: (name, process, opts) => workers.createWorker(name, process, opts),
      close: () => workers.close(),
    };
  };

  test("a timer-fired delivery whose drain fails is kept in deliveryErrors, and the first close rejects with it", async () => {
    const lost = new Error("drain failed");
    const backend = createInProcessQueueBackend(failingDrains(lost));
    const queue = backend.createQueue<Job, Job>("q");
    await queue.enqueue("lost", { state: { id: "lost" }, context: { id: "ctx" } });
    await wait(20);
    expect(backend.deliveryErrors).toEqual([lost]);

    const closed = await backend.close().then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(closed instanceof AggregateError)) throw new Error(`expected close to reject with an AggregateError, got ${String(closed)}`);
    expect(closed.errors).toEqual([lost]);
    // Reported once: a repeated close resolves.
    expect(await backend.close()).toBeUndefined();
  });

  test("a drain its caller started rejects to that caller and is no delivery failure", async () => {
    const lost = new Error("drain failed");
    const backend = createInProcessQueueBackend(failingDrains(lost));
    const queue = backend.createQueue<Job, Job>("q");
    await expect(queue.drain()).rejects.toBe(lost);
    expect(backend.deliveryErrors).toEqual([]);
    expect(await backend.close()).toBeUndefined();
  });
});

describe("createJwtSigner", () => {
  test("publishes its one key under its kid and every alias kid, so a token signed under any of them verifies against the JWKS", async () => {
    const signer = await createJwtSigner("main-kid", ["alias-kid"]);
    expect(signer.jwks.keys.map((k) => k.kid)).toEqual(["main-kid", "alias-kid"]);
    for (const key of signer.jwks.keys) expect(key).toMatchObject({ alg: "RS256", use: "sig" });
    expect(new Set(signer.jwks.keys.map((k) => k.n)).size).toBe(1);

    const jwks = createLocalJWKSet({ keys: [...signer.jwks.keys] });
    const underMain = await signer.sign({ sub: "s" });
    const underAlias = await signer.sign({ sub: "s" }, { kid: "alias-kid" });
    expect(decodeProtectedHeader(underMain).kid).toBe("main-kid");
    expect(decodeProtectedHeader(underAlias).kid).toBe("alias-kid");
    expect((await jwtVerify(underMain, jwks)).payload.sub).toBe("s");
    expect((await jwtVerify(underAlias, jwks)).payload.sub).toBe("s");
    expect(unwrap(await signer.verify(underAlias), "verify alias")).toMatchObject({ sub: "s" });

    const unpublished = await signer.sign({ sub: "s" }, { kid: "unpublished-kid" });
    await expect(jwtVerify(unpublished, jwks)).rejects.toThrow();
  });

  test("verify refuses a token another signer signed", async () => {
    const signer = await createJwtSigner("kid");
    const other = await createJwtSigner("kid");
    const verified = await signer.verify(await other.sign({ sub: "s" }));
    expect(verified.ok).toBe(false);
  });
});

describe("createCapturingAuditSink", () => {
  test("records each call on the LogPort audit channel with its level, message and payload, in call order", () => {
    const audit = createCapturingAuditSink();
    const payload = { runId: "run-1", outcome: "accepted" };
    audit.sink.info("hitl-decision", payload);
    audit.sink.warn("capability broker refused authority");
    audit.sink.error("capability broker audit emission failed — record may be lost", { runId: "run-2" });
    expect(audit.records).toEqual([
      { method: "info", args: ["hitl-decision", payload] },
      { method: "warn", args: ["capability broker refused authority"] },
      { method: "error", args: ["capability broker audit emission failed — record may be lost", { runId: "run-2" }] },
    ]);
  });
});

describe("auditPayloadTagged", () => {
  const TAG = "hitl-decision";
  const payload = { runId: "run-1", outcome: "accepted" };

  test("a record whose message is the tag answers its payload, at any level", () => {
    expect(auditPayloadTagged({ method: "info", args: [TAG, payload] }, TAG)).toBe(payload);
    expect(auditPayloadTagged({ method: "warn", args: [TAG, payload] }, TAG)).toBe(payload);
  });

  test("a tagged record without a payload answers {}, which no audit record schema accepts", () => {
    expect(auditPayloadTagged({ method: "info", args: [TAG] }, TAG)).toEqual({});
  });

  test("a record under any other message is not tagged, even when its payload carries the tag as a value", () => {
    expect(auditPayloadTagged({ method: "info", args: ["delegation-reauthorization", payload] }, TAG)).toBeUndefined();
    expect(auditPayloadTagged({ method: "info", args: ["capability broker minted authority", { event: TAG, outcome: "accepted" }] }, TAG)).toBeUndefined();
    expect(auditPayloadTagged({ method: "info", args: [`${TAG}-extra`, payload] }, TAG)).toBeUndefined();
  });

  test("reads exactly what production's audit channel writes through the capturing sink", () => {
    const audit = createCapturingAuditSink();
    audit.sink.info("capability broker minted authority", { runId: "run-1", outcome: TAG });
    audit.sink.info(TAG, payload);
    expect(audit.records.map((call) => auditPayloadTagged(call, TAG))).toEqual([undefined, payload]);
  });
});
