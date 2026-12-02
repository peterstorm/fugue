/**
 * Tests for the Redis DelegatedCustodyStore (adapters/delegated-custody-store-redis.ts),
 * the production custody store for sync and HITL runs (D2).
 *
 * These rows pin what the store asks of Redis, over an in-memory HitlRedisPort
 * judged by a test clock that refuses what Redis refuses (an EX or PX that is
 * not a positive whole number): put's one SET NX with TTL custodyTtlSecOf of the
 * binding expiry, whole seconds, never above HITL_RUN_TTL_SEC, so an idle record
 * is evicted by its binding expiry (INV-4's idle-eviction cover); revoke's one
 * set-if-value on the raw bytes read, even where a re-encoding would differ,
 * with a PX in whole milliseconds that never outlives the binding expiry, even
 * one in fractional milliseconds (a JWT NumericDate's); tenant isolation of the
 * key; and every Redis failure answered as the port's Err. The fenced commit
 * (createReauthorizationCommit) is one setAllIfValues guarded on the record
 * bytes read, writing the record and the custody together or nothing; it
 * refuses a closed window, another run and custody outliving the record before
 * asking Redis anything, and answers a failing or rejecting client as
 * store-failed (IN-42).
 *
 * The store's contract (CT-3's DelegatedCustodyStore) is one shared case table
 * run over this store and over the test fake alike, over a live Redis too when
 * REDIS_URL is set, with the tenant-purge cover beside it. Both live in
 * __tests__/custody-reestablishment.matrix.test.ts, which may import the fake
 * and the supervisor's purgeTenantKeyspace; this directory may not.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { err, ok, runId } from "@fuguejs/framework";
import { createCustodyCipher } from "../custody-cipher.js";
import { createReauthorizationCommit, createRedisDelegatedCustodyStore } from "../delegated-custody-store-redis.js";
import type { AgentClientId } from "../../domain/auth.js";
import type { CustodyBinding, DelegatedCustodyStore, HeldFor, HeldRead, ReauthorizedRecord, Reestablished } from "../../domain/delegated-custody-contract.js";
import { custodyTtlSecOf, parseCustodySeconds, transitionCustody } from "../../domain/delegated-custody.js";
import { epochMsOf } from "../../domain/duration.js";
import type { HostError } from "../../domain/host-error.js";
import { custodyKeyOf, encodeCustody } from "../../domain/port/delegated-custody-store.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { CustodyKeyring, EntraObjectId, EntraTenantId, EpochMs } from "../../domain/run-authority-contract.js";
import { tenantId, type TenantId } from "../../domain/tenant-id.js";
import type { HitlRedisPort, RedisExpiry } from "../../ports.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** config.ts's HITL_RUN_TTL_SEC default: the run record's retention, which custody never outlives. */
const HITL_RUN_TTL_SEC = 604_800;
const START = 1_900_000_000_000;
const SECRET = "custody-store-sentinel-refresh-3c9d1e7f0a2b4c6d8e0f1a3b5c7d9e1f";

const tenantOf = (raw: string): TenantId => {
  const parsed = tenantId(raw);
  if (!parsed.ok) throw new Error(`test tenant "${raw}" is invalid`);
  return parsed.value;
};

/** Test-only: a keyring as loadConfig's parser would build it. */
const cipher = createCustodyCipher({ active: "k1", keys: new Map([["k1", crypto.getRandomValues(new Uint8Array(32))]]) } as unknown as CustodyKeyring);

/** Test-only: custodyBindingOf's shape for a run expiring at `expiresAtMs`. */
const bindingOf = (run: string, expiresAtMs: number): CustodyBinding =>
  ({
    runId: runId(run),
    agentClientId: "agent-custody" as AgentClientId,
    entra: { oid: "0c0c0c0c-0000-4000-8000-00000000000c" as EntraObjectId, tid: "0d0d0d0d-0000-4000-8000-00000000000d" as EntraTenantId },
    expiresAtMs: epochMsOf(expiresAtMs),
  }) as CustodyBinding;

/** Establishment's successor through LC-1's own guard: sealed under `binding` at `nowMs`, capped at capSec ≤ runTtlSec. */
const heldUnder = async (binding: CustodyBinding, nowMs: EpochMs, capSec = HITL_RUN_TTL_SEC, runTtlSec = HITL_RUN_TTL_SEC): Promise<HeldFor> => {
  const cap = parseCustodySeconds(capSec, runTtlSec);
  if (!cap.ok) throw new Error(`cap ${capSec} over run TTL ${runTtlSec}`);
  const sealed = await cipher.seal(binding, redactSecret(SECRET));
  const held = transitionCustody({ kind: "absent" }, { kind: "establish", sealed, nowMs, cap: cap.value });
  if (!held.ok) throw new Error(`establish refused: ${held.error.kind}`);
  return held.value;
};

const heldReadOf = async (store: DelegatedCustodyStore, binding: CustodyBinding): Promise<HeldRead> => {
  const read = await store.get(binding);
  if (!read.ok || read.value.kind !== "held") throw new Error(`expected held custody, got ${JSON.stringify(read)}`);
  return read.value;
};

const REVOKED_AT_REST = encodeCustody({ kind: "revoked", reason: "refused" });

const custodyPrefixOf = (tenant: TenantId): string => `fugue:${tenant}:authority:custody:`;

// ── An in-memory HitlRedisPort judged by a test clock ────────────────────────

type CustodyCommands = Pick<HitlRedisPort, "get" | "setNx" | "setIfValue" | "del">;

type ClockedRedis = {
  readonly redis: CustodyCommands;
  /** A raw SET with a TTL, as another writer would leave the key. */
  readonly set: (key: string, value: string, expiresInSec: number) => void;
  /** Every live key under `prefix` with its bytes. */
  readonly entries: (prefix: string) => ReadonlyMap<string, string>;
  /** Whole seconds left on a live key; undefined for an absent key or one with no expiry. */
  readonly ttlSecOf: (key: string) => number | undefined;
};

type Stored = { readonly value: string; readonly expiresAtMs: number | undefined };

/** Redis refuses an EX or PX that is not a positive whole number ("value is not an integer or out of range") and writes nothing. */
const refusedExpiryOf = (opts: Partial<RedisExpiry> | undefined): HostError | undefined => {
  const amount = opts?.expiresInMs ?? opts?.expiresInSec;
  return amount === undefined || (Number.isInteger(amount) && amount > 0)
    ? undefined
    : { kind: "redis-unavailable", operation: `SET with expiry ${String(amount)}: ERR value is not an integer or out of range` };
};

/** Redis's string semantics over a Map: a key past its expiry is gone on access, as Redis judges by its own clock. */
const createClockedRedis = (now: () => number): ClockedRedis => {
  const strings = new Map<string, Stored>();
  const live = (key: string): Stored | undefined => {
    const stored = strings.get(key);
    if (stored === undefined || stored.expiresAtMs === undefined || now() < stored.expiresAtMs) return stored;
    strings.delete(key);
    return undefined;
  };
  const expiryOf = (opts: { readonly expiresInSec?: number; readonly expiresInMs?: number } | undefined): number | undefined => {
    if (opts?.expiresInMs !== undefined) return now() + opts.expiresInMs;
    return opts?.expiresInSec === undefined ? undefined : now() + opts.expiresInSec * 1_000;
  };
  return {
    redis: {
      get: async (key) => ok(live(key)?.value ?? null),
      setNx: async (key, value, opts) => {
        const refused = refusedExpiryOf(opts);
        if (refused !== undefined) return err(refused);
        if (live(key) !== undefined) return ok(false);
        strings.set(key, { value, expiresAtMs: expiryOf(opts) });
        return ok(true);
      },
      setIfValue: async (guardKey, expected, key, value, opts) => {
        const refused = refusedExpiryOf(opts);
        if (refused !== undefined) return err(refused);
        if (live(guardKey)?.value !== expected) return ok(false);
        strings.set(key, { value, expiresAtMs: expiryOf(opts) });
        return ok(true);
      },
      del: async (key, ...more) => ok([key, ...more].filter((k) => live(k) !== undefined && strings.delete(k)).length),
    },
    set: (key, value, expiresInSec) => void strings.set(key, { value, expiresAtMs: now() + expiresInSec * 1_000 }),
    entries: (prefix) =>
      new Map(
        [...strings.keys()].flatMap((key) => {
          const stored = key.startsWith(prefix) ? live(key) : undefined;
          return stored === undefined ? [] : [[key, stored.value] as const];
        }),
      ),
    ttlSecOf: (key) => {
      const expiresAtMs = live(key)?.expiresAtMs;
      return expiresAtMs === undefined ? undefined : Math.floor((expiresAtMs - now()) / 1_000);
    },
  };
};

/** A settable test clock, START by default. */
const testClock = () => {
  let at = START;
  return {
    now: (): EpochMs => epochMsOf(at),
    set: (ms: number) => {
      at = ms;
    },
  };
};

// ── Redis-only rows: what the store asks of Redis ────────────────────────────

describe("the Redis store: put's one SET NX and INV-4's idle-eviction cover", () => {
  it("TTL = custodyTtlSecOf(binding expiry, now) whole seconds, ≤ the cap ≤ HITL_RUN_TTL_SEC; the record is evicted by the binding expiry", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .integer({ min: 60, max: HITL_RUN_TTL_SEC })
          .chain((runTtlSec) =>
            fc.integer({ min: 2, max: runTtlSec }).chain((capSec) => fc.tuple(fc.constant(runTtlSec), fc.constant(capSec), fc.integer({ min: 1_000, max: capSec * 1_000 }))),
          ),
        fc.integer({ min: 0, max: 999 }),
        async ([runTtlSec, capSec, lifetimeMs], startOffsetMs) => {
          const clock = testClock();
          clock.set(START + startOffsetMs);
          const memory = createClockedRedis(clock.now);
          const tenant = tenantOf("idle-tenant");
          const store = createRedisDelegatedCustodyStore(memory.redis, tenant);
          const binding = bindingOf("idle", clock.now() + lifetimeMs);
          const establishedAt = clock.now();

          expect(await store.put(await heldUnder(binding, establishedAt, capSec, runTtlSec), establishedAt)).toEqual(ok(undefined));
          const ttlSec = memory.ttlSecOf(custodyKeyOf(tenant, binding.runId)) ?? Number.NaN;
          expect(ttlSec).toBe(custodyTtlSecOf(binding.expiresAtMs, establishedAt));
          expect(Number.isInteger(ttlSec)).toBe(true);
          expect(ttlSec).toBeGreaterThanOrEqual(1);
          expect(ttlSec).toBeLessThanOrEqual(capSec);
          expect(ttlSec).toBeLessThanOrEqual(runTtlSec);

          clock.set(establishedAt + ttlSec * 1_000 - 1);
          expect((await store.get(binding)).ok).toBe(true);
          expect(memory.entries(custodyPrefixOf(tenant)).size).toBe(1);
          clock.set(binding.expiresAtMs);
          expect(await store.get(binding)).toEqual(ok({ kind: "absent" }));
          expect(memory.entries(custodyPrefixOf(tenant)).size).toBe(0);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("put is one SET NX carrying the TTL, nothing else: an existing key is never written over", async () => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const tenant = tenantOf("setnx-tenant");
    const calls: unknown[] = [];
    const store = createRedisDelegatedCustodyStore(
      {
        ...memory.redis,
        setNx: async (key, value, opts) => {
          calls.push(["setNx", key, opts]);
          return memory.redis.setNx(key, value, opts);
        },
      },
      tenant,
    );
    const binding = bindingOf("setnx", START + 90_500);
    const first = await heldUnder(binding, clock.now());
    await store.put(first, clock.now());
    await store.put(await heldUnder(binding, clock.now()), clock.now());

    const key = custodyKeyOf(tenant, binding.runId);
    expect(calls).toEqual([
      ["setNx", key, { expiresInSec: 90 }],
      ["setNx", key, { expiresInSec: 90 }],
    ]);
    expect([...memory.entries(custodyPrefixOf(tenant)).values()]).toEqual([encodeCustody(first)]);
  });
});

describe("the Redis store: revoke's set-if-value on the bytes read", () => {
  it("guards on the raw bytes read even where a re-encoding would differ", async () => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const tenant = tenantOf("reencoded-tenant");
    const store = createRedisDelegatedCustodyStore(memory.redis, tenant);
    const binding = bindingOf("reencoded", START + 600_000);
    const { kid, iv, ciphertext } = (await heldUnder(binding, clock.now())).sealed.credential;
    // The same record as another writer encoded it: another key order and spacing than encodeCustody's.
    const foreign = JSON.stringify({ sealed: { ciphertext, iv, kid }, kind: "held" }, null, 1);
    memory.set(custodyKeyOf(tenant, binding.runId), foreign, 600);

    const read = await heldReadOf(store, binding);
    expect(read.version.raw).toBe(foreign);
    expect(await store.revoke(read, clock.now())).toEqual(ok("revoked"));
    expect(await store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
  });

  it("is one setIfValue guarded on the record's own key, the revoked marker expiring at the binding's expiry", async () => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const tenant = tenantOf("revoke-tenant");
    const calls: unknown[] = [];
    const store = createRedisDelegatedCustodyStore(
      {
        ...memory.redis,
        setIfValue: async (guardKey, expected, key, value, opts) => {
          calls.push([guardKey, expected, key, value, opts]);
          return memory.redis.setIfValue(guardKey, expected, key, value, opts);
        },
      },
      tenant,
    );
    const binding = bindingOf("revoke-write", START + 600_000);
    await store.put(await heldUnder(binding, clock.now()), clock.now());
    const read = await heldReadOf(store, binding);
    clock.set(START + 100_250);

    expect(await store.revoke(read, clock.now())).toEqual(ok("revoked"));
    const key = custodyKeyOf(tenant, binding.runId);
    expect(calls).toEqual([[key, read.version.raw, key, REVOKED_AT_REST, { expiresInMs: 499_750 }]]);
    clock.set(binding.expiresAtMs - 1);
    expect(await store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
    clock.set(binding.expiresAtMs);
    expect(await store.get(binding)).toEqual(ok({ kind: "absent" }));
  });

  /** A store whose every set-if-value is recorded with the PX it asked for, over a fresh clocked Redis. */
  const revokesRecorded = (tenantName: string) => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const tenant = tenantOf(tenantName);
    const asked: (number | undefined)[] = [];
    const store = createRedisDelegatedCustodyStore(
      {
        ...memory.redis,
        setIfValue: async (guardKey, expected, key, value, opts) => {
          asked.push(opts.expiresInMs);
          return memory.redis.setIfValue(guardKey, expected, key, value, opts);
        },
      },
      tenant,
    );
    return { clock, memory, tenant, store, asked };
  };

  it("a revoke past the binding expiry asks nothing of Redis", async () => {
    const { clock, store, asked } = revokesRecorded("revoke-late-tenant");
    const binding = bindingOf("revoke-late", START + 600_000);
    await store.put(await heldUnder(binding, clock.now()), clock.now());
    const read = await heldReadOf(store, binding);

    expect(await store.revoke(read, epochMsOf(binding.expiresAtMs + 1))).toEqual(ok("not-current"));
    expect(asked).toEqual([]);
  });

  it("a binding expiry in fractional milliseconds (a JWT NumericDate's) is revoked with a whole-millisecond PX, floored to never outlive it", async () => {
    const { clock, memory, tenant, store, asked } = revokesRecorded("fractional-tenant");
    const binding = bindingOf("fractional", START + 600_000.5);
    await store.put(await heldUnder(binding, clock.now()), clock.now());
    const read = await heldReadOf(store, binding);
    clock.set(START + 100_000);

    expect(await store.revoke(read, clock.now())).toEqual(ok("revoked"));
    expect(asked).toEqual([500_000]);
    expect([...memory.entries(custodyPrefixOf(tenant)).values()]).toEqual([REVOKED_AT_REST]);
    clock.set(START + 599_999);
    expect(await store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
    clock.set(START + 600_000);
    expect(await store.get(binding)).toEqual(ok({ kind: "absent" }));
  });

  it("one whole millisecond to the binding expiry still revokes; under one is not-current and asks nothing of Redis", async () => {
    const { clock, memory, tenant, store, asked } = revokesRecorded("last-millisecond-tenant");
    const binding = bindingOf("last-millisecond", START + 600_000.5);
    const held = await heldUnder(binding, clock.now());
    await store.put(held, clock.now());
    const read = await heldReadOf(store, binding);

    expect(await store.revoke(read, epochMsOf(START + 600_000))).toEqual(ok("not-current"));
    expect(asked).toEqual([]);
    expect([...memory.entries(custodyPrefixOf(tenant)).values()]).toEqual([encodeCustody(held)]);
    expect(await store.revoke(read, epochMsOf(START + 599_999.5))).toEqual(ok("revoked"));
    expect(asked).toEqual([1]);
  });

  it("for any binding expiry and revoke instant, the PX asked is a whole number of milliseconds within the last millisecond before the expiry", async () => {
    const instant = fc.oneof(fc.integer({ min: 1_000, max: 600_000 }), fc.double({ min: 1_000, max: 600_000, noNaN: true }));
    const remaining = fc.oneof(fc.integer({ min: 1, max: 1_000 }), fc.double({ min: Number.MIN_VALUE, max: 1_000, noNaN: true }));
    await fc.assert(
      fc.asyncProperty(instant, remaining, async (lifetimeMs, remainingMs) => {
        const { clock, store, asked } = revokesRecorded("any-expiry-tenant");
        const binding = bindingOf("any-expiry", START + lifetimeMs);
        await store.put(await heldUnder(binding, clock.now()), clock.now());
        const read = await heldReadOf(store, binding);
        const revokeAt = binding.expiresAtMs - Math.min(remainingMs, lifetimeMs);
        const answer = await store.revoke(read, epochMsOf(revokeAt));

        const left = binding.expiresAtMs - revokeAt;
        if (left < 1) {
          expect(answer).toEqual(ok("not-current"));
          expect(asked).toEqual([]);
          return;
        }
        expect(answer).toEqual(ok("revoked"));
        const [px] = asked as [number];
        expect(asked).toHaveLength(1);
        expect(Number.isInteger(px)).toBe(true);
        expect(px).toBeGreaterThanOrEqual(1);
        expect(px).toBeLessThanOrEqual(left);
        expect(px).toBeGreaterThan(left - 1);
      }),
      { numRuns: 200 },
    );
  });
});

describe("the Redis store: the tenant keyspace", () => {
  it("one tenant's store never reads, revokes or deletes another tenant's custody of the same run id", async () => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const owner = tenantOf("owner-tenant");
    const other = tenantOf("other-tenant");
    const ownerStore = createRedisDelegatedCustodyStore(memory.redis, owner);
    const otherStore = createRedisDelegatedCustodyStore(memory.redis, other);
    const binding = bindingOf("same-run", START + 600_000);
    const held = await heldUnder(binding, clock.now());
    await ownerStore.put(held, clock.now());
    const read = await heldReadOf(ownerStore, binding);

    expect(await otherStore.get(binding)).toEqual(ok({ kind: "absent" }));
    expect(await otherStore.revoke(read, clock.now())).toEqual(ok("not-current"));
    expect(await otherStore.delete(binding.runId)).toEqual(ok(undefined));
    expect(memory.entries(custodyPrefixOf(other)).size).toBe(0);
    expect([...memory.entries(custodyPrefixOf(owner)).values()]).toEqual([encodeCustody(held)]);
  });
});

describe("the Redis store: a Redis failure is the port's Err, never a state", () => {
  const failure = (operation: string): HostError => ({ kind: "redis-unavailable", operation });

  it("a failed GET, SET NX, set-if-value or DEL answers its error", async () => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const tenant = tenantOf("failing-tenant");
    const healthy = createRedisDelegatedCustodyStore(memory.redis, tenant);
    const failing = createRedisDelegatedCustodyStore(
      {
        get: async () => err(failure("GET")),
        setNx: async () => err(failure("SETNX")),
        setIfValue: async () => err(failure("SET-IF-VALUE")),
        del: async () => err(failure("DEL")),
      },
      tenant,
    );
    const binding = bindingOf("failing", START + 600_000);
    const held = await heldUnder(binding, clock.now());
    await healthy.put(held, clock.now());
    const read = await heldReadOf(healthy, binding);

    expect(await failing.get(binding)).toEqual(err(failure("GET")));
    expect(await failing.put(held, clock.now())).toEqual(err(failure("SETNX")));
    expect(await failing.revoke(read, clock.now())).toEqual(err(failure("SET-IF-VALUE")));
    expect(await failing.delete(binding.runId)).toEqual(err(failure("DEL")));
  });

  it("bytes at rest that are neither a sealed credential nor the revoked marker are a defect, named by run id alone", async () => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const tenant = tenantOf("corrupt-tenant");
    const store = createRedisDelegatedCustodyStore(memory.redis, tenant);
    const binding = bindingOf("corrupt", START + 600_000);
    memory.set(custodyKeyOf(tenant, binding.runId), JSON.stringify({ kind: "held", plaintext: SECRET }), 60);

    const read = await store.get(binding);
    expect(read.ok ? undefined : read.error.kind).toBe("internal-invariant-violated");
    expect(JSON.stringify(read)).not.toContain(SECRET);
  });
});

// ── The fenced commit: record and custody in one transaction (CT-3, INV-7) ────

describe("createReauthorizationCommit: one setAllIfValues guarded on the record bytes read, or nothing", () => {
  const RECORD_TTL_SEC = HITL_RUN_TTL_SEC;
  const runRecordKeyOf = (tenant: TenantId, run: string): string => `fugue:${tenant}:hitl:run:${run}`;

  /** The clocked Redis with the commit's transaction: guards read and writes made in one step, each write with its own TTL. */
  const committing = (memory: ClockedRedis) => {
    const transactions: { readonly guards: readonly unknown[]; readonly writes: readonly { readonly key: string; readonly opts: RedisExpiry }[] }[] = [];
    const port = {
      ...memory.redis,
      setAllIfValues: async (
        guards: readonly { readonly key: string; readonly expectedValue: string }[],
        writes: readonly { readonly key: string; readonly value: string; readonly opts: RedisExpiry }[],
      ) => {
        transactions.push({ guards, writes: writes.map(({ key, opts }) => ({ key, opts })) });
        for (const guard of guards) {
          const read = await memory.redis.get(guard.key);
          if (!read.ok || read.value !== guard.expectedValue) return ok(false);
        }
        for (const write of writes) memory.set(write.key, write.value, write.opts.expiresInSec ?? 0);
        return ok(true);
      },
    } as unknown as HitlRedisPort;
    return { port, transactions };
  };

  /** Test-only: the re-established bound and held as reestablishDelegation builds them, for `run` expiring at `expiresAtMs`. */
  const reestablishedFor = async (run: string, expiresAtMs: number, nowMs: EpochMs, boundRun = run): Promise<Reestablished> => {
    const held = await heldUnder(bindingOf(run, expiresAtMs), nowMs);
    return { bound: { runId: runId(boundRun), authority: {} }, held } as unknown as Reestablished;
  };

  /** Test-only: the re-authorized record as the run store's planner builds it, replacing the bytes `raw`. */
  const recordFor = (tenant: TenantId, run: string, raw: string, ttlSec = RECORD_TTL_SEC): ReauthorizedRecord =>
    ({ version: { runId: runId(run), key: runRecordKeyOf(tenant, run), raw }, value: `${raw}+reauthorized`, ttlSec }) as unknown as ReauthorizedRecord;

  const commitWorld = (tenant: TenantId) => {
    const clock = testClock();
    const memory = createClockedRedis(clock.now);
    const { port, transactions } = committing(memory);
    return { clock, memory, transactions, commit: createReauthorizationCommit(port, tenant), port };
  };

  it("committed: the record and the custody written together, the record at its TTL, custody at custodyTtlSecOf of its binding expiry", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2_000, max: HITL_RUN_TTL_SEC * 1_000 }), async (remainingMs) => {
        const tenant = tenantOf("commit-tenant");
        const world = commitWorld(tenant);
        world.memory.set(runRecordKeyOf(tenant, "committed"), "awaiting", RECORD_TTL_SEC);
        const reestablished = await reestablishedFor("committed", START + remainingMs, world.clock.now());

        const answered = await world.commit(recordFor(tenant, "committed", "awaiting"), reestablished, world.clock.now());

        expect(answered).toEqual(ok("committed"));
        const custodyTtl = custodyTtlSecOf(epochMsOf(START + remainingMs), world.clock.now());
        expect(world.transactions).toEqual([
          {
            guards: [{ key: runRecordKeyOf(tenant, "committed"), expectedValue: "awaiting" }],
            writes: [
              { key: runRecordKeyOf(tenant, "committed"), opts: { expiresInSec: RECORD_TTL_SEC } },
              { key: custodyKeyOf(tenant, runId("committed")), opts: { expiresInSec: custodyTtl } },
            ],
          },
        ]);
        expect(world.memory.entries(custodyPrefixOf(tenant)).get(custodyKeyOf(tenant, runId("committed")))).toBe(encodeCustody(reestablished.held));
        expect(world.memory.ttlSecOf(custodyKeyOf(tenant, runId("committed")))).toBeLessThanOrEqual(RECORD_TTL_SEC);
      }),
      { numRuns: 40 },
    );
  });

  const notCurrent: readonly { readonly name: string; readonly arrange: (memory: ClockedRedis, key: string) => void }[] = [
    { name: "a concurrent winner rewrote the record", arrange: (memory, key) => memory.set(key, "the winner's bytes", RECORD_TTL_SEC) },
    { name: "the record was evicted (or ended) after the read", arrange: () => {} },
  ];
  for (const { name, arrange } of notCurrent) {
    it(`not-current when ${name}: zero keys written, custody never outlives its record`, async () => {
      const tenant = tenantOf("raced-tenant");
      const world = commitWorld(tenant);
      arrange(world.memory, runRecordKeyOf(tenant, "raced"));
      const reestablished = await reestablishedFor("raced", START + 600_000, world.clock.now());

      expect(await world.commit(recordFor(tenant, "raced", "awaiting"), reestablished, world.clock.now())).toEqual(ok("not-current"));
      expect(world.memory.entries(custodyPrefixOf(tenant)).size).toBe(0);
      expect(world.memory.entries(runRecordKeyOf(tenant, "raced")).get(runRecordKeyOf(tenant, "raced"))).not.toBe("awaiting+reauthorized");
    });
  }

  it("IN-13: under one second of custody at the commit's clock is window-closed, asking nothing of Redis", async () => {
    const tenant = tenantOf("closed-tenant");
    const world = commitWorld(tenant);
    world.memory.set(runRecordKeyOf(tenant, "closed"), "awaiting", RECORD_TTL_SEC);
    const reestablished = await reestablishedFor("closed", START + 600_000, world.clock.now());
    world.clock.set(START + 600_000 - 999);

    expect(await world.commit(recordFor(tenant, "closed", "awaiting"), reestablished, world.clock.now())).toEqual(err({ kind: "window-closed" }));
    expect(world.transactions).toEqual([]);
    expect(world.memory.entries(custodyPrefixOf(tenant)).size).toBe(0);
  });

  it("a Reestablished of another run than the record is run-mismatch, asking nothing of Redis", async () => {
    const tenant = tenantOf("mismatch-tenant");
    const world = commitWorld(tenant);
    world.memory.set(runRecordKeyOf(tenant, "mine"), "awaiting", RECORD_TTL_SEC);
    for (const reestablished of [
      await reestablishedFor("theirs", START + 600_000, world.clock.now()),
      await reestablishedFor("mine", START + 600_000, world.clock.now(), "theirs"),
    ]) {
      expect(await world.commit(recordFor(tenant, "mine", "awaiting"), reestablished, world.clock.now())).toEqual(
        err({ kind: "invariant-violated", check: "run-mismatch" }),
      );
    }
    expect(world.transactions).toEqual([]);
  });

  it("custody that would outlive the record's TTL is custody-outlives-record, asking nothing of Redis", async () => {
    const tenant = tenantOf("outlive-tenant");
    const world = commitWorld(tenant);
    const reestablished = await reestablishedFor("outlive", START + 600_000, world.clock.now());

    expect(await world.commit(recordFor(tenant, "outlive", "awaiting", 599), reestablished, world.clock.now())).toEqual(
      err({ kind: "invariant-violated", check: "custody-outlives-record" }),
    );
    expect(await world.commit(recordFor(tenant, "outlive", "awaiting", 600), reestablished, world.clock.now())).toEqual(ok("not-current"));
    expect(world.transactions).toHaveLength(1);
  });

  it("IN-42: a failed transaction is store-failed, and a rejecting client is store-failed too, never a rejection", async () => {
    const tenant = tenantOf("failed-tenant");
    const clock = testClock();
    const reestablished = await reestablishedFor("failed", START + 600_000, clock.now());
    const record = recordFor(tenant, "failed", "awaiting");
    const failure: HostError = { kind: "redis-unavailable", operation: "SET-ALL-IF-VALUES" };

    const failing = createReauthorizationCommit({ setAllIfValues: async () => err(failure) } as unknown as HitlRedisPort, tenant);
    expect(await failing(record, reestablished, clock.now())).toEqual(err({ kind: "store-failed", error: failure }));

    const rejecting = createReauthorizationCommit(
      { setAllIfValues: async () => Promise.reject(new Error("connection reset")) } as unknown as HitlRedisPort,
      tenant,
    );
    const answered = await rejecting(record, reestablished, clock.now());
    expect(answered.ok).toBe(false);
    if (!answered.ok && answered.error.kind === "store-failed") expect(answered.error.error.kind).toBe("internal-invariant-violated");
    expect(JSON.stringify(answered)).not.toContain(SECRET);
  });
});
