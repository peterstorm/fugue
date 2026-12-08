/**
 * Tests for the Redis DelegatedCustodyStore (adapters/delegated-custody-store-redis.ts),
 * the production custody store for sync and HITL runs (D2).
 *
 * These rows pin what the store asks of Redis, over the shared in-memory
 * HitlRedisPort (fixtures/memory-redis.ts) judged by a test clock, which
 * refuses what Redis refuses (an EX or PX that is not a positive whole
 * number): put's one SET NX with TTL custodyTtlSecOf of the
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
 * store-failed (IN-42). The fake's transaction is guard-then-write in one
 * step, so its rows cannot catch a commit that stops being atomic; the
 * commit's rows over a live Redis (REDIS_URL set) can: concurrent commits on
 * one record read, of which exactly one lands its record and its custody
 * together.
 *
 * The store's contract (CT-3's DelegatedCustodyStore) is one shared case table
 * run over this store and over the test fake alike, over a live Redis too when
 * REDIS_URL is set, with the tenant-purge cover beside it. Both live in
 * __tests__/custody-reestablishment.matrix.test.ts, which may import the fake
 * and the supervisor's purgeTenantKeyspace; this directory may not.
 */

import { afterAll, describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { err, ok, runId } from "@fuguejs/framework";
import { createCustodyCipher } from "../custody-cipher.js";
import {
  createReauthorizationCommit,
  createRedisDelegatedCustodyStore,
  decideReauthorizationCommit,
  type ReestablishedCustody,
} from "../delegated-custody-store-redis.js";
import { createRedisConnectivity, requireHitlRedisPort } from "../redis-connectivity.js";
import { unwrap } from "./fixtures/capability-authority-kit.js";
import { custodyBindingFrom, custodyBoundFrom, heldOf, HITL_RUN_TTL_SEC, tenantOf } from "./fixtures/custody-binding.js";
import { custodyKeyringOf } from "./fixtures/custody-keyring.js";
import { createMemoryRedis, type MemoryRedis } from "./fixtures/memory-redis.js";
import type { CustodyBinding, DelegatedCustodyStore, HeldFor, HeldRead, ReauthorizedRecord, Reestablished } from "../../domain/delegated-custody-contract.js";
import { custodyBindingOf, custodyTtlSecOf, parseReestablished } from "../../domain/delegated-custody.js";
import { epochMsOf } from "../../domain/duration.js";
import type { HostError } from "../../domain/host-error.js";
import { custodyKeyOf, encodeCustody } from "../../domain/port/delegated-custody-store.js";
import { redactSecret } from "../../domain/redacted-secret.js";
import type { EpochMs } from "../../domain/run-authority-contract.js";
import type { TenantId } from "../../domain/tenant-id.js";
import type { HitlRedisPort, RedisGuardedWrite, RedisPort, RedisValueGuard } from "../../ports.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const START = 1_900_000_000_000;
const SECRET = "custody-store-sentinel-refresh-3c9d1e7f0a2b4c6d8e0f1a3b5c7d9e1f";

const cipher = createCustodyCipher(custodyKeyringOf());

/** custodyBindingOf's binding for a run expiring at `expiresAtMs` (fixtures/custody-binding.ts). */
const bindingOf = (run: string, expiresAtMs: number): CustodyBinding => custodyBindingFrom({ run, expiresAtMs });

/** Establishment's successor through LC-1's own guard: sealed under `binding` at `nowMs`, capped at capSec ≤ runTtlSec. */
const heldUnder = async (binding: CustodyBinding, nowMs: EpochMs, capSec?: number, runTtlSec?: number): Promise<HeldFor> =>
  heldOf(await cipher.seal(binding, redactSecret(SECRET)), nowMs, capSec, runTtlSec);

const heldReadOf = async (store: DelegatedCustodyStore, binding: CustodyBinding): Promise<HeldRead> => {
  const read = await store.get(binding);
  if (!read.ok || read.value.kind !== "held") throw new Error(`expected held custody, got ${JSON.stringify(read)}`);
  return read.value;
};

const REVOKED_AT_REST = encodeCustody({ kind: "revoked", reason: "refused" });

const custodyPrefixOf = (tenant: TenantId): string => `fugue:${tenant}:authority:custody:`;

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
          const memory = createMemoryRedis({ now: clock.now });
          const tenant = tenantOf("idle-tenant");
          const store = createRedisDelegatedCustodyStore(memory.port, tenant);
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
    const memory = createMemoryRedis({ now: clock.now });
    const tenant = tenantOf("setnx-tenant");
    const calls: unknown[] = [];
    const store = createRedisDelegatedCustodyStore(
      {
        ...memory.port,
        setNx: async (key, value, opts) => {
          calls.push(["setNx", key, opts]);
          return memory.port.setNx(key, value, opts);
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
    const memory = createMemoryRedis({ now: clock.now });
    const tenant = tenantOf("reencoded-tenant");
    const store = createRedisDelegatedCustodyStore(memory.port, tenant);
    const binding = bindingOf("reencoded", START + 600_000);
    const { kid, iv, ciphertext } = (await heldUnder(binding, clock.now())).sealed.credential;
    // The same record as another writer encoded it: another key order and spacing than encodeCustody's.
    const foreign = JSON.stringify({ sealed: { ciphertext, iv, kid }, kind: "held" }, null, 1);
    memory.seed(custodyKeyOf(tenant, binding.runId), foreign, 600);

    const read = await heldReadOf(store, binding);
    expect(read.version.raw).toBe(foreign);
    expect(await store.revoke(read, clock.now())).toEqual(ok("revoked"));
    expect(await store.get(binding)).toEqual(ok({ kind: "revoked", reason: "refused" }));
  });

  it("is one setIfValue guarded on the record's own key, the revoked marker expiring at the binding's expiry", async () => {
    const clock = testClock();
    const memory = createMemoryRedis({ now: clock.now });
    const tenant = tenantOf("revoke-tenant");
    const calls: unknown[] = [];
    const store = createRedisDelegatedCustodyStore(
      {
        ...memory.port,
        setIfValue: async (guardKey, expected, key, value, opts) => {
          calls.push([guardKey, expected, key, value, opts]);
          return memory.port.setIfValue(guardKey, expected, key, value, opts);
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
    const memory = createMemoryRedis({ now: clock.now });
    const tenant = tenantOf(tenantName);
    const asked: (number | undefined)[] = [];
    const store = createRedisDelegatedCustodyStore(
      {
        ...memory.port,
        setIfValue: async (guardKey, expected, key, value, opts) => {
          asked.push(opts.expiresInMs);
          return memory.port.setIfValue(guardKey, expected, key, value, opts);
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
    const memory = createMemoryRedis({ now: clock.now });
    const owner = tenantOf("owner-tenant");
    const other = tenantOf("other-tenant");
    const ownerStore = createRedisDelegatedCustodyStore(memory.port, owner);
    const otherStore = createRedisDelegatedCustodyStore(memory.port, other);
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
    const memory = createMemoryRedis({ now: clock.now });
    const tenant = tenantOf("failing-tenant");
    const healthy = createRedisDelegatedCustodyStore(memory.port, tenant);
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
    const memory = createMemoryRedis({ now: clock.now });
    const tenant = tenantOf("corrupt-tenant");
    const store = createRedisDelegatedCustodyStore(memory.port, tenant);
    const binding = bindingOf("corrupt", START + 600_000);
    memory.seed(custodyKeyOf(tenant, binding.runId), JSON.stringify({ kind: "held", plaintext: SECRET }), 60);

    const read = await store.get(binding);
    expect(read.ok ? undefined : read.error.kind).toBe("internal-invariant-violated");
    expect(JSON.stringify(read)).not.toContain(SECRET);
  });
});

// ── The fenced commit: record and custody in one transaction (CT-3, INV-7) ────

const RECORD_TTL_SEC = HITL_RUN_TTL_SEC;
const runRecordKeyOf = (tenant: TenantId, run: string): string => `fugue:${tenant}:hitl:run:${run}`;

/** One setAllIfValues the commit asked: its guards, and each write's key and TTL. */
type Transaction = { readonly guards: readonly RedisValueGuard[]; readonly writes: readonly Pick<RedisGuardedWrite, "key" | "opts">[] };

/**
 * The Reestablished of run `run` whose custody expires at `expiresAtMs`, held
 * from `nowMs`, through its one builder (parseReestablished) over a bound
 * authority and its guard-checked custody sealed under that authority's own
 * binding.
 */
const reestablishedFor = async (run: string, expiresAtMs: number, nowMs: EpochMs): Promise<Reestablished> => {
  const bound = custodyBoundFrom({ run, expiresAtMs });
  return unwrap(parseReestablished(bound, await heldUnder(custodyBindingOf(bound), nowMs)), "parseReestablished");
};

/**
 * Test-only forgery, kept deliberately: the re-authorized record replacing the
 * bytes `raw` with `value`. The commit is the layer below the run store's
 * planner (planReauthorizedRecord), the record's one builder, and re-checks
 * what it guarantees, so its refusal rows need a record that builder refuses
 * to make (custody outliving the record). The commit reads only the record's
 * version, value and TTL.
 */
const recordFor = (tenant: TenantId, run: string, raw: string, ttlSec = RECORD_TTL_SEC, value = `${raw}+reauthorized`): ReauthorizedRecord =>
  ({ version: { runId: runId(run), key: runRecordKeyOf(tenant, run), raw }, value, ttlSec }) as unknown as ReauthorizedRecord;

describe("createReauthorizationCommit: one setAllIfValues guarded on the record bytes read, or nothing", () => {

  /** The clocked Redis's own all-or-nothing setAllIfValues, each transaction it is asked recorded by its guards and its writes' keys and TTLs. */
  const committing = (memory: MemoryRedis): { readonly port: HitlRedisPort; readonly transactions: Transaction[] } => {
    const transactions: Transaction[] = [];
    const port: HitlRedisPort = {
      ...memory.port,
      setAllIfValues: (guards, writes) => {
        transactions.push({ guards, writes: writes.map(({ key, opts }) => ({ key, opts })) });
        return memory.port.setAllIfValues(guards, writes);
      },
    };
    return { port, transactions };
  };

  const commitWorld = (tenant: TenantId) => {
    const clock = testClock();
    const memory = createMemoryRedis({ now: clock.now });
    const { port, transactions } = committing(memory);
    return { clock, memory, transactions, commit: createReauthorizationCommit(port, tenant), port };
  };

  it("committed: the record and the custody written together, the record at its TTL, custody at custodyTtlSecOf of its binding expiry", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2_000, max: HITL_RUN_TTL_SEC * 1_000 }), async (remainingMs) => {
        const tenant = tenantOf("commit-tenant");
        const world = commitWorld(tenant);
        world.memory.seed(runRecordKeyOf(tenant, "committed"), "awaiting", RECORD_TTL_SEC);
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
        expect(world.memory.value(runRecordKeyOf(tenant, "committed"))).toBe("awaiting+reauthorized");
        expect(world.memory.ttlSecOf(runRecordKeyOf(tenant, "committed"))).toBe(RECORD_TTL_SEC);
        expect(world.memory.ttlSecOf(custodyKeyOf(tenant, runId("committed")))).toBe(custodyTtl);
        expect(world.memory.ttlSecOf(custodyKeyOf(tenant, runId("committed")))).toBeLessThanOrEqual(RECORD_TTL_SEC);
      }),
      { numRuns: 40 },
    );
  });

  const notCurrent: readonly { readonly name: string; readonly arrange: (memory: MemoryRedis, key: string) => void }[] = [
    { name: "a concurrent winner rewrote the record", arrange: (memory, key) => memory.seed(key, "the winner's bytes", RECORD_TTL_SEC) },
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
    world.memory.seed(runRecordKeyOf(tenant, "closed"), "awaiting", RECORD_TTL_SEC);
    const reestablished = await reestablishedFor("closed", START + 600_000, world.clock.now());
    world.clock.set(START + 600_000 - 999);

    expect(await world.commit(recordFor(tenant, "closed", "awaiting"), reestablished, world.clock.now())).toEqual(err({ kind: "window-closed" }));
    expect(world.transactions).toEqual([]);
    expect(world.memory.entries(custodyPrefixOf(tenant)).size).toBe(0);
  });

  it("a Reestablished of another run than the record is run-mismatch, asking nothing of Redis", async () => {
    // A bound and a held of two runs are never one Reestablished (parseReestablished refuses them);
    // the decision's own rows below cover each half of the run check.
    const tenant = tenantOf("mismatch-tenant");
    const world = commitWorld(tenant);
    world.memory.seed(runRecordKeyOf(tenant, "mine"), "awaiting", RECORD_TTL_SEC);
    const theirs = await reestablishedFor("theirs", START + 600_000, world.clock.now());

    expect(await world.commit(recordFor(tenant, "mine", "awaiting"), theirs, world.clock.now())).toEqual(
      err({ kind: "invariant-violated", check: "run-mismatch" }),
    );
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

    const { port } = createMemoryRedis({ now: clock.now });

    const failing = createReauthorizationCommit({ ...port, setAllIfValues: async () => err(failure) }, tenant);
    expect(await failing(record, reestablished, clock.now())).toEqual(err({ kind: "store-failed", error: failure }));

    const rejecting = createReauthorizationCommit({ ...port, setAllIfValues: async () => Promise.reject(new Error("connection reset")) }, tenant);
    const answered = await rejecting(record, reestablished, clock.now());
    expect(answered).toMatchObject({ ok: false, error: { kind: "store-failed", error: { kind: "internal-invariant-violated" } } });
    expect(JSON.stringify(answered)).not.toContain(SECRET);
  });
});

// ── The fenced commit's decision, without Redis ──────────────────────────────

describe("decideReauthorizationCommit: the commit's three refusals and its one write, pure", () => {
  const tenant = tenantOf("decide-tenant");
  const NOW = epochMsOf(START);

  /**
   * What the decision reads of a Reestablished: a bound and a held of the runs named, the held established an hour
   * before its expiry so any expiry relative to NOW is representable. The two runs may differ, which no Reestablished
   * carries, so each half of the run check is reached.
   */
  const reestablishedAt = async (heldRun: string, boundRun: string, expiresAtMs: number): Promise<ReestablishedCustody> => ({
    bound: { runId: runId(boundRun) },
    held: heldOf(await cipher.seal(bindingOf(heldRun, expiresAtMs), redactSecret(SECRET))),
  });

  const runsArb = fc.constantFrom(
    { held: "mine", bound: "mine" },
    { held: "theirs", bound: "mine" },
    { held: "mine", bound: "theirs" },
  );

  it("property: the refusals in order (another run, under one second of custody, custody outliving the record), else the one guarded write", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -5_000, max: 2 * HITL_RUN_TTL_SEC * 1_000 }),
        fc.integer({ min: 1, max: HITL_RUN_TTL_SEC }),
        runsArb,
        async (remainingMs, recordTtlSec, runs) => {
          const reestablished = await reestablishedAt(runs.held, runs.bound, START + remainingMs);
          const decided = decideReauthorizationCommit(tenant, recordFor(tenant, "mine", "awaiting", recordTtlSec), reestablished, NOW);

          if (runs.held !== "mine" || runs.bound !== "mine") {
            expect(decided).toEqual(err({ kind: "invariant-violated", check: "run-mismatch" }));
            return;
          }
          if (remainingMs < 1_000) {
            expect(decided).toEqual(err({ kind: "window-closed" }));
            return;
          }
          if (!decided.ok) {
            expect(decided.error).toEqual({ kind: "invariant-violated", check: "custody-outlives-record" });
            expect(remainingMs).toBeGreaterThan(recordTtlSec * 1_000);
            return;
          }
          const [recordWrite, custodyWrite] = decided.value.writes;
          expect(decided.value.guards).toEqual([{ key: runRecordKeyOf(tenant, "mine"), expectedValue: "awaiting" }]);
          expect(recordWrite).toEqual({ key: runRecordKeyOf(tenant, "mine"), value: "awaiting+reauthorized", opts: { expiresInSec: recordTtlSec } });
          expect(custodyWrite?.key).toBe(custodyKeyOf(tenant, runId("mine")));
          expect(custodyWrite?.value).toBe(encodeCustody(reestablished.held));
          // Custody is idle-evicted by its binding expiry and never outlives the record it was committed with.
          const custodyTtl = custodyWrite?.opts.expiresInSec ?? 0;
          expect(custodyTtl).toBeGreaterThanOrEqual(1);
          expect(custodyTtl).toBeLessThanOrEqual(recordTtlSec);
          expect(custodyTtl * 1_000).toBeLessThanOrEqual(remainingMs);
          expect(decided.value.writes).toHaveLength(2);
        },
      ),
      { numRuns: 120 },
    );
  });

  it("the decision takes only what it reads, and the commit still takes the Reestablished proof", async () => {
    const reestablished = await reestablishedFor("mine", START + 600_000, NOW);
    const custody: ReestablishedCustody = { bound: { runId: runId("mine") }, held: reestablished.held };
    const record = recordFor(tenant, "mine", "awaiting");
    // A Reestablished is a ReestablishedCustody as it stands: the commit hands its proof to the decision unchanged.
    expect(decideReauthorizationCommit(tenant, record, reestablished, NOW)).toEqual(decideReauthorizationCommit(tenant, record, custody, NOW));
    const commit = createReauthorizationCommit(createMemoryRedis({ now: () => NOW }).port, tenant);
    // @ts-expect-error — the commit writes custody only with the proof that it is sealed under the re-established authority's own binding.
    const unproven: Promise<unknown> = commit(record, custody, NOW);
    expect(await unproven).toEqual(ok("not-current"));
  });
});

// ── The fenced commit over a live Redis ──────────────────────────────────────

const liveRedisUrl = process.env.REDIS_URL;

describe.skipIf(liveRedisUrl === undefined)("createReauthorizationCommit over a live Redis: the WATCH/MULTI transaction is all or nothing", () => {
  const opened: { readonly redis: RedisPort; readonly keys: string[]; readonly disconnect: () => Promise<void> }[] = [];

  /** `count` connections to the live Redis, each its own client as each worker holds one, over one fresh tenant. */
  const liveConnections = async (count: number) => {
    if (liveRedisUrl === undefined) throw new Error("REDIS_URL unset");
    const tenant = tenantOf(`commit-${crypto.randomUUID()}`);
    const ports: HitlRedisPort[] = [];
    for (let i = 0; i < count; i++) {
      const connected = await createRedisConnectivity(liveRedisUrl);
      if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
      const { redis, disconnect } = connected.value;
      opened.push({ redis, keys: [runRecordKeyOf(tenant, "live"), custodyKeyOf(tenant, runId("live"))], disconnect });
      ports.push(requireHitlRedisPort(redis));
    }
    const [first] = ports;
    if (first === undefined) throw new Error("no live connection");
    return { tenant, ports, first, recordKey: runRecordKeyOf(tenant, "live"), custodyKey: custodyKeyOf(tenant, runId("live")) };
  };

  afterAll(async () => {
    for (const { redis, keys } of opened) {
      const [key, ...more] = keys;
      if (key !== undefined) await redis.del(key, ...more);
    }
    for (const { disconnect } of opened) await disconnect();
  });

  it("committed: the record and the custody both land, each with the bytes asked", async () => {
    const { tenant, first, recordKey, custodyKey } = await liveConnections(1);
    expect((await first.setNx(recordKey, "awaiting", { expiresInSec: RECORD_TTL_SEC })).ok).toBe(true);
    const nowMs = epochMsOf(Date.now());
    const reestablished = await reestablishedFor("live", nowMs + 600_000, nowMs);

    expect(await createReauthorizationCommit(first, tenant)(recordFor(tenant, "live", "awaiting"), reestablished, nowMs)).toEqual(ok("committed"));
    expect(await first.get(recordKey)).toEqual(ok("awaiting+reauthorized"));
    expect(await first.get(custodyKey)).toEqual(ok(encodeCustody(reestablished.held)));
  });

  it("not-current when the record moved since the read: neither key is written", async () => {
    const { tenant, first, recordKey, custodyKey } = await liveConnections(1);
    expect((await first.setNx(recordKey, "the winner's bytes", { expiresInSec: RECORD_TTL_SEC })).ok).toBe(true);
    const nowMs = epochMsOf(Date.now());
    const reestablished = await reestablishedFor("live", nowMs + 600_000, nowMs);

    expect(await createReauthorizationCommit(first, tenant)(recordFor(tenant, "live", "awaiting"), reestablished, nowMs)).toEqual(ok("not-current"));
    expect(await first.get(recordKey)).toEqual(ok("the winner's bytes"));
    expect(await first.get(custodyKey)).toEqual(ok(null));
  });

  it("concurrent commits on one record read, each on its own connection: exactly one commits, and the record and custody left are both its own", async () => {
    const CONTENDERS = 6;
    const { tenant, ports, first, recordKey, custodyKey } = await liveConnections(CONTENDERS);
    expect((await first.setNx(recordKey, "awaiting", { expiresInSec: RECORD_TTL_SEC })).ok).toBe(true);
    const nowMs = epochMsOf(Date.now());
    const contenders = await Promise.all(
      ports.map(async (port, i) => ({
        commit: createReauthorizationCommit(port, tenant),
        record: recordFor(tenant, "live", "awaiting", RECORD_TTL_SEC, `awaiting+reauthorized-by-${i}`),
        reestablished: await reestablishedFor("live", nowMs + 600_000, nowMs),
      })),
    );

    const answers = await Promise.all(contenders.map(({ commit, record, reestablished }) => commit(record, reestablished, nowMs)));

    const winners = contenders.filter((_, i) => {
      const answer = answers[i];
      return answer !== undefined && answer.ok && answer.value === "committed";
    });
    expect(winners).toHaveLength(1);
    expect(answers.filter((answer) => answer.ok && answer.value === "not-current")).toHaveLength(CONTENDERS - 1);
    const [winner] = winners;
    if (winner === undefined) throw new Error("expected one committed contender");
    expect(await first.get(recordKey)).toEqual(ok(winner.record.value));
    expect(await first.get(custodyKey)).toEqual(ok(encodeCustody(winner.reestablished.held)));
  });
});
