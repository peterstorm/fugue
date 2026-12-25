/**
 * The DelegatedCustodyStore contract (fixtures/custody-store-contract.ts)
 * over every custody store: the in-memory test fake the INV-4 and INV-7 owner
 * rows trust, the production Redis store over an in-memory HitlRedisPort, and
 * the production Redis store over a live Redis when REDIS_URL is set.
 *
 * Beside it, INV-4's tenant-purge cover: purgeTenantKeyspace reclaims every
 * custody record of a deregistered tenant and no other tenant's.
 *
 * These rows live under src/__tests__ because adapters/__tests__ may import
 * neither the fake nor the supervisor; the Redis-only rows stay in
 * adapters/__tests__/delegated-custody-store-redis.test.ts.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { ok } from "@fuguejs/framework";
import { createRedisDelegatedCustodyStore } from "../adapters/delegated-custody-store-redis.js";
import { createRedisConnectivity, requireHitlRedisPort } from "../adapters/redis-connectivity.js";
import { epochMsOf } from "../domain/duration.js";
import type { DurationMs } from "../domain/primitives.js";
import { custodyKeyOf, encodeCustody } from "../domain/port/delegated-custody-store.js";
import { tenantId, type TenantId } from "../domain/tenant-id.js";
import type { RedisPort } from "../ports.js";
import { purgeTenantKeyspace } from "../supervisor/lifecycle/purge-keyspace.js";
import { createClockControl } from "./acceptance/support/clock-control.js";
import { createInMemoryRedis } from "./acceptance/support/in-memory-redis.js";
import {
  established,
  fakeCustodyBackend,
  heldReadIn,
  inMemoryRedisCustodyBackend,
  runCustodyStoreContract,
  sealedHeld,
  type ContractWorld,
} from "./fixtures/custody-store-contract.js";
import { required } from "./fixtures/delegation-fixtures.js";

const OPENED_AT = epochMsOf(1_950_000_000_000);
const TENANT = required(tenantId("contract-tenant"), "tenant");

/** The one controlled clock: the store fake and the in-memory Redis's TTLs both read it. */
const clock = createClockControl();
afterEach(() => clock.restore());

/** A step of the controlled clock: what the fake's and the in-memory Redis's expiry both judge by. */
const advanceClock = async (by: DurationMs): Promise<void> => clock.advance(by);

for (const backend of [fakeCustodyBackend(TENANT), inMemoryRedisCustodyBackend(TENANT)]) {
  describe(`the custody store contract: ${backend.name}`, () =>
    runCustodyStoreContract(() => {
      clock.set(OPENED_AT);
      const { store, atRest } = backend.open(clock.now);
      return { tenant: TENANT, store, now: clock.now, advance: advanceClock, atRest: async () => atRest() };
    }));
}

// ── INV-4's tenant-purge cover ───────────────────────────────────────────────

describe("INV-4 tenant-purge cover: purgeTenantKeyspace reclaims the tenant's custody", () => {
  test("held and revoked custody of a deregistered tenant is gone after its purge; another tenant's custody of the same run stays", async () => {
    clock.set(OPENED_AT);
    const memory = createInMemoryRedis();
    const other: TenantId = required(tenantId("other-tenant"), "tenant");
    const purgedWorld: ContractWorld = {
      tenant: TENANT,
      store: createRedisDelegatedCustodyStore(memory.redis, TENANT),
      now: clock.now,
      advance: advanceClock,
      atRest: async () => new Map(memory.entries(`fugue:${TENANT}:`).map(({ key, value }) => [key, value] as const)),
    };
    const kept = createRedisDelegatedCustodyStore(memory.redis, other);
    const { binding } = await established(purgedWorld, "purged-held");
    const revoked = await established(purgedWorld, "purged-revoked");
    expect(await purgedWorld.store.revoke(await heldReadIn(purgedWorld, revoked.binding), clock.now())).toEqual(ok("revoked"));
    const keptHeld = await sealedHeld(binding, clock.now());
    expect(await kept.put(keptHeld, clock.now())).toEqual(ok(undefined));

    expect(await purgeTenantKeyspace(memory.redis, TENANT)).toEqual(ok(2));
    expect((await purgedWorld.atRest()).size).toBe(0);
    expect(await purgedWorld.store.get(binding)).toEqual(ok({ kind: "absent" }));
    expect(await purgedWorld.store.get(revoked.binding)).toEqual(ok({ kind: "absent" }));
    expect(memory.entries(`fugue:${other}:`)).toEqual([{ key: custodyKeyOf(other, binding.runId), value: encodeCustody(keptHeld) }]);
  });
});

// ── The contract over a live Redis ───────────────────────────────────────────

const liveRedisUrl = process.env.REDIS_URL;

describe.skipIf(liveRedisUrl === undefined)("the custody store contract: the Redis custody store over a live Redis", () => {
  const opened: { readonly redis: RedisPort; readonly tenant: TenantId; readonly disconnect: () => Promise<void> }[] = [];

  /**
   * Every live key under the tenant's custody prefix, by SCAN over the admin
   * connection. A failed SCAN or GET fails the row: a key left out of the scan
   * would let an "absent" or "nothing written" assertion pass vacuously. A key
   * expired between the SCAN and its GET reads null and is not at rest.
   */
  const scanCustody = async (redis: RedisPort, liveTenant: TenantId): Promise<ReadonlyMap<string, string>> => {
    const found = new Map<string, string>();
    let cursor = "0";
    do {
      const page = await redis.scan(`fugue:${liveTenant}:authority:custody:*`, cursor);
      if (!page.ok) throw new Error(`scan failed: ${page.error.kind}`);
      for (const key of page.value.keys) {
        const value = await redis.get(key);
        if (!value.ok) throw new Error(`get of a scanned custody key failed: ${value.error.kind}`);
        if (value.value !== null) found.set(key, value.value);
      }
      cursor = page.value.cursor;
    } while (cursor !== "0");
    return found;
  };

  const liveWorld = async (): Promise<ContractWorld> => {
    if (liveRedisUrl === undefined) throw new Error("REDIS_URL unset");
    const connected = await createRedisConnectivity(liveRedisUrl);
    if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
    const { redis, disconnect } = connected.value;
    const liveTenant = required(tenantId(`custody-${crypto.randomUUID()}`), "live test tenant");
    opened.push({ redis, tenant: liveTenant, disconnect });
    return {
      tenant: liveTenant,
      store: createRedisDelegatedCustodyStore(requireHitlRedisPort(redis), liveTenant),
      now: () => epochMsOf(Date.now()),
      // The server judges expiry by its own clock: time passes for it only by waiting.
      advance: (by) => Bun.sleep(by),
      atRest: () => scanCustody(redis, liveTenant),
    };
  };

  afterAll(async () => {
    for (const { redis, tenant: liveTenant } of opened) await purgeTenantKeyspace(redis, liveTenant);
    for (const { disconnect } of opened) await disconnect();
  });

  runCustodyStoreContract(liveWorld, "server");
});
