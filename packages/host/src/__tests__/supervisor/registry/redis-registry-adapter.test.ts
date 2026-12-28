/**
 * Redis tenant registry adapter tests (FR-022, FR-023, FR-024, AD-5).
 *
 * Uses the in-memory Redis/pub-sub fake (no real Redis). Covers:
 *   - round-trip persist/read of `fugue:tenants:<id>` (secrets reference only),
 *   - pub/sub event emission on each mutation,
 *   - fail-closed behavior when the RedisPort returns `!ok` — surfaces a
 *     redis-disconnected/unavailable HostError, fires the degraded hook, does
 *     NOT throw, and does NOT advance the in-memory view.
 */

import { describe, it, expect } from "bun:test";
import { markSecretsRef } from "../../../domain/tenant.js";
import type { TenantId } from "../../../domain/tenant.js";
import { tenantConfig } from "../../../supervisor/registry/tenant-registry.js";
import type {
  ActiveTenantConfig,
  DeregisteredTenantConfig,
  TenantConfigBase,
  TenantRegistry,
} from "../../../supervisor/registry/tenant-registry.js";
import {
  createRedisTenantRegistry,
  createInMemoryRedisFake,
  subscribeTenantEvents,
  TENANT_KEY_PREFIX,
  TENANT_EVENTS_CHANNEL,
} from "../../../supervisor/registry/redis-registry-adapter.js";
import { markTeam } from "../../../domain/auth.js";
import { tid } from "../../fixtures/tenant-id.js";
import { botAppId } from "../../../domain/__tests__/fixtures/bot-app-id.js";

const makeConfig = (id: string, overrides: Partial<TenantConfigBase> = {}): ActiveTenantConfig => {
  const r = tenantConfig({
    id: tid(id),
    team: markTeam(`${id}-team`),
    keycloakClientMapping: { realm: "fugue", clientId: `${id}-client`, agentClientIdsByDag: { "lead-desk": `${id}-agent` } },
    fsRoot: `/srv/${id}`,
    dagsRoot: `/dags/${id}`,
    secretsRef: markSecretsRef(`vault://${id}/secrets`),
    admission: { maxConcurrentRuns: 4, maxQueuedRuns: 8 },
    eagerPin: false,
    ...overrides,
  });
  if (!r.ok) throw new Error("bad config");
  return r.value;
};

describe("redis tenant registry — round-trip persistence", () => {
  it.each([
    ["with a Teams bot", { teamsBotAppId: botAppId("11111111-2222-4333-8444-555555555555") }],
    ["without one, as every record before 0.18.0", {}],
  ])("hydrates a tenant %s as it was registered", async (_name, bot) => {
    const fake = createInMemoryRedisFake();
    const cfg = makeConfig("acme", bot);
    expect((await createRedisTenantRegistry(fake.redis, fake.pubsub).register(cfg, 1000)).ok).toBe(true);
    const restarted = createRedisTenantRegistry(fake.redis, fake.pubsub);
    expect((await restarted.hydrate()).ok).toBe(true);
    expect(restarted.snapshot().entries.get(tid("acme"))).toEqual(cfg);
  });

  it("persists fugue:tenants:<id> and hydrates it back", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const cfg = makeConfig("acme");

    const res = await reg.register(cfg, 1000);
    expect(res.ok).toBe(true);

    // Key is exactly fugue:tenants:acme
    expect(fake.store.has(`${TENANT_KEY_PREFIX}acme`)).toBe(true);

    // Persisted record carries the secrets REFERENCE, never a value.
    const raw = fake.store.get(`${TENANT_KEY_PREFIX}acme`)!;
    const parsed = JSON.parse(raw);
    expect(parsed.secretsRef).toBe("vault://acme/secrets");
    expect(parsed.id).toBe("acme");
    // dagsRoot is persisted (it is load-bearing config the worker spawns with).
    expect(parsed.dagsRoot).toBe("/dags/acme");

    // Fresh adapter hydrates the same config from Redis.
    const reg2 = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const hydrated = await reg2.hydrate();
    expect(hydrated.ok).toBe(true);
    const look = reg2.lookup(tid("acme"));
    expect(look.ok && look.value.fsRoot).toBe("/srv/acme");
    // dagsRoot survives the round-trip — without it the rehydrated worker would
    // fall back to the inherited pod-wide DAGS_LOCAL_PATH (the whole tree).
    expect(look.ok && look.value.dagsRoot).toBe("/dags/acme");
  });

  it("in-memory lookup is fail-closed for unknown tenant", () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const look = reg.lookup(tid("ghost"));
    expect(look.ok).toBe(false);
    if (!look.ok) expect(look.error.kind).toBe("tenant-unknown");
  });
});

describe("redis tenant registry — pub/sub emission (AD-5)", () => {
  it("publishes a 'registered' event on register", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    expect(fake.published.length).toBe(1);
    expect(fake.published[0]!.channel).toBe(TENANT_EVENTS_CHANNEL);
    expect(JSON.parse(fake.published[0]!.message)).toEqual({ kind: "registered", tenant: "acme" });
  });

  it("publishes a 'deregistered' event on deregister", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    fake.published.length = 0;
    await reg.deregister(tid("acme"), 1500);
    expect(fake.published.length).toBe(1);
    expect(JSON.parse(fake.published[0]!.message)).toEqual({ kind: "deregistered", tenant: "acme" });
    // Deregistered config is RETAINED in Redis with a tombstone (FR-023 grace window).
    const raw = fake.store.get(`${TENANT_KEY_PREFIX}acme`)!;
    expect(JSON.parse(raw).deregisteredAt).toBe(1500);
  });

  it("publishes a 'reconfigured' event on reconfigure", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    fake.published.length = 0;
    const res = await reg.reconfigure(makeConfig("acme", { fsRoot: "/srv/acme/v2" }), 2000);
    expect(res.ok).toBe(true);
    expect(JSON.parse(fake.published[0]!.message)).toEqual({ kind: "reconfigured", tenant: "acme" });
  });

  it("deregistering an absent tenant publishes NO event (idempotent no-op)", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const res = await reg.deregister(tid("ghost"), 1500);
    expect(res.ok).toBe(true);
    expect(fake.published.length).toBe(0);
  });

  it("a subscriber observes published events through the bus", async () => {
    const fake = createInMemoryRedisFake();
    const observed: string[] = [];
    const sub = await subscribeTenantEvents(fake.pubsub, (e) => { observed.push(`${e.kind}:${e.tenant}`); });
    expect(sub.ok).toBe(true);
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    expect(observed).toEqual(["registered:acme", "deregistered:acme"]);
    if (sub.ok) await sub.value.unsubscribe();
  });

  it("a malformed bus message is dropped, not thrown", async () => {
    const fake = createInMemoryRedisFake();
    const observed: string[] = [];
    const sub = await subscribeTenantEvents(fake.pubsub, (e) => { observed.push(e.tenant); });
    expect(sub.ok).toBe(true);
    // Publish raw garbage directly on the channel.
    await fake.pubsub.publish(TENANT_EVENTS_CHANNEL, "not json");
    await fake.pubsub.publish(TENANT_EVENTS_CHANNEL, JSON.stringify({ kind: "bogus", tenant: "x" }));
    expect(observed).toEqual([]); // both dropped, no throw
  });

  for (const mode of ["throw", "reject"] as const) {
    it(`isolates and logs a handler ${mode} without breaking later events`, async () => {
      const fake = createInMemoryRedisFake();
      const errors: Array<{ readonly message: string; readonly data?: Record<string, unknown> | undefined }> = [];
      let calls = 0;
      const logger = {
        info: () => {},
        warn: () => {},
        error: (message: string, data?: Record<string, unknown>) => { errors.push({ message, data }); },
      };
      const sub = await subscribeTenantEvents(
        fake.pubsub,
        () => {
          calls += 1;
          if (calls === 1) {
            if (mode === "throw") throw new Error("sync callback exploded");
            return Promise.reject(new Error("async callback exploded"));
          }
          return undefined;
        },
        {},
        logger,
      );
      expect(sub.ok).toBe(true);

      await fake.pubsub.publish(TENANT_EVENTS_CHANNEL, JSON.stringify({ kind: "registered", tenant: "acme" }));
      await Promise.resolve();
      await fake.pubsub.publish(TENANT_EVENTS_CHANNEL, JSON.stringify({ kind: "reconfigured", tenant: "acme" }));
      await Promise.resolve();

      expect(calls).toBe(2);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain("Tenant event handler failed");
      expect(errors[0]?.data).toMatchObject({
        kind: "registered",
        tenant: "acme",
        error: mode === "throw" ? "sync callback exploded" : "async callback exploded",
      });
      if (sub.ok) await sub.value.unsubscribe();
    });
  }
});

describe("redis tenant registry — fail-closed (FR-022 / FR-023)", () => {
  it("register surfaces redis-unavailable and fires onRedisDead when Redis is down (no throw)", async () => {
    const fake = createInMemoryRedisFake();
    let dead = 0;
    let alive = 0;
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub, {
      onRedisDead: () => { dead += 1; },
      onRedisAlive: () => { alive += 1; },
    });
    fake.setFail(true);

    const res = await reg.register(makeConfig("acme"), 1000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    expect(dead).toBe(1);
    expect(alive).toBe(0);
    // In-memory view NOT advanced — memory never diverges from a write that didn't land.
    expect(reg.lookup(tid("acme")).ok).toBe(false);
  });

  it("a publish failure also fails closed (write landed but event did not)", async () => {
    const fake = createInMemoryRedisFake();
    let dead = 0;
    // Make ONLY publish fail by wrapping the fake's pubsub.
    const flakyPubsub = {
      publish: async () => ({ ok: false as const, error: { kind: "redis-unavailable" as const, operation: "publish" } }),
      subscribe: fake.pubsub.subscribe,
    };
    const reg = createRedisTenantRegistry(fake.redis, flakyPubsub, { onRedisDead: () => { dead += 1; } });
    const res = await reg.register(makeConfig("acme"), 1000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    expect(dead).toBe(1);
    expect(reg.lookup(tid("acme")).ok).toBe(false);
  });

  it("hydrate fails closed when scan/get is down", async () => {
    const fake = createInMemoryRedisFake();
    let dead = 0;
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub, { onRedisDead: () => { dead += 1; } });
    fake.setFail(true);
    const res = await reg.hydrate();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    expect(dead).toBe(1);
  });

  it("a Redis client that THROWS is caught and converted to fail-closed (never propagates)", async () => {
    const throwingRedis = {
      get: async () => { throw new Error("ECONNRESET"); },
      set: async () => { throw new Error("ECONNRESET"); },
      del: async () => { throw new Error("x"); },
      scan: async () => { throw new Error("x"); },
      setNx: async () => { throw new Error("x"); },
      sAdd: async () => { throw new Error("x"); },
      sRem: async () => { throw new Error("x"); },
      sMembers: async () => { throw new Error("x"); },
      compareAndDelete: async () => { throw new Error("x"); },
    };
    const fake = createInMemoryRedisFake();
    let dead = 0;
    const reg = createRedisTenantRegistry(throwingRedis, fake.pubsub, { onRedisDead: () => { dead += 1; } });
    // Must not throw — must return a fail-closed Result.
    const res = await reg.register(makeConfig("acme"), 1000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    expect(dead).toBe(1);
  });

  it("latches degradation and returns a typed error even when rendering, logging, and the dead hook throw", async () => {
    const fake = createInMemoryRedisFake();
    const hostile = Object.create(null) as { toString: () => string };
    hostile.toString = () => { throw new Error("cannot render"); };
    const redis = {
      ...fake.redis,
      set: async () => { throw hostile; },
    };
    const reg = createRedisTenantRegistry(
      redis,
      fake.pubsub,
      { onRedisDead: () => { throw new Error("dead hook unavailable"); } },
      {
        info: () => {},
        warn: () => { throw new Error("logger unavailable"); },
        error: () => {},
      },
    );

    const result = await reg.register(makeConfig("acme"), 1000);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("redis-unavailable");
    const gated = reg.resolveForNewRun(tid("ghost"));
    expect(gated.ok).toBe(false);
    if (!gated.ok) expect(gated.error.kind).toBe("redis-unavailable");
  });

  it("recovers: onRedisAlive fires after a successful op following an outage", async () => {
    const fake = createInMemoryRedisFake();
    let alive = 0;
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub, { onRedisAlive: () => { alive += 1; } });
    const res = await reg.register(makeConfig("acme"), 1000);
    expect(res.ok).toBe(true);
    expect(alive).toBe(1);
  });
});

describe("redis tenant registry — persists the CORE-NORMALIZED entry (CRITICAL 1)", () => {
  it("register persists status:active and NO deregisteredAt", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    const parsed = JSON.parse(fake.store.get(`${TENANT_KEY_PREFIX}acme`)!);
    expect(parsed.status).toBe("active");
    expect("deregisteredAt" in parsed).toBe(false);
  });

  it("reconfigure persists status:active and NO deregisteredAt", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.reconfigure(makeConfig("acme", { fsRoot: "/srv/acme/v2" }), 2000);
    const parsed = JSON.parse(fake.store.get(`${TENANT_KEY_PREFIX}acme`)!);
    expect(parsed.status).toBe("active");
    expect(parsed.fsRoot).toBe("/srv/acme/v2");
    expect("deregisteredAt" in parsed).toBe(false);
  });

  it("deregister persists the committed deregistered (tombstoned) variant", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    const parsed = JSON.parse(fake.store.get(`${TENANT_KEY_PREFIX}acme`)!);
    expect(parsed.status).toBe("deregistered");
    expect(parsed.deregisteredAt).toBe(1500);
  });
});

describe("redis tenant registry — idempotent no-op suppresses re-persist + duplicate event", () => {
  it("re-registering an identical config does NOT re-write or re-publish", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const cfg = makeConfig("acme");
    await reg.register(cfg, 1000);
    expect(fake.published.length).toBe(1);
    // Tamper with the stored record so we can detect any redundant overwrite.
    fake.store.set(`${TENANT_KEY_PREFIX}acme`, "SENTINEL");
    const res = await reg.register(cfg, 2000);
    expect(res.ok).toBe(true);
    // No re-persist (sentinel untouched) and no duplicate event.
    expect(fake.store.get(`${TENANT_KEY_PREFIX}acme`)).toBe("SENTINEL");
    expect(fake.published.length).toBe(1);
  });

  it("reconfiguring with an identical config does NOT re-write or re-publish", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const cfg = makeConfig("acme");
    await reg.register(cfg, 1000);
    fake.published.length = 0;
    fake.store.set(`${TENANT_KEY_PREFIX}acme`, "SENTINEL");
    const res = await reg.reconfigure(cfg, 2000);
    expect(res.ok).toBe(true);
    expect(fake.store.get(`${TENANT_KEY_PREFIX}acme`)).toBe("SENTINEL");
    expect(fake.published.length).toBe(0);
  });
});

describe("redis tenant registry — reconfigure of an unknown tenant fails closed (no persist, no event)", () => {
  it("returns tenant-unknown, writes nothing, publishes nothing", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const res = await reg.reconfigure(makeConfig("ghost"), 2000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("tenant-unknown");
    expect(fake.store.size).toBe(0);
    expect(fake.published.length).toBe(0);
  });
});

describe("redis tenant registry — resolveForNewRun fail-closed seam (FR-022 / FR-023)", () => {
  it("fails closed (redis-unavailable) for NEW runs while degraded, but lookup still serves in-flight", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);

    // Drive the adapter into the degraded edge via a failed write.
    fake.setFail(true);
    const down = await reg.register(makeConfig("acme", { fsRoot: "/srv/acme/x" }), 1100);
    expect(down.ok).toBe(false);

    // NEW-run resolution fails closed…
    const newRun = reg.resolveForNewRun(tid("acme"));
    expect(newRun.ok).toBe(false);
    if (!newRun.ok) expect(newRun.error.kind).toBe("redis-unavailable");

    // …but the IN-FLIGHT / read-only snapshot lookup keeps serving (FR-023).
    const inflight = reg.lookup(tid("acme"));
    expect(inflight.ok).toBe(true);
    if (inflight.ok) expect(inflight.value.fsRoot).toBe("/srv/acme");
  });

  it("resolveForNewRun works again after recovery (a successful op clears degraded)", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);

    fake.setFail(true);
    await reg.register(makeConfig("acme", { fsRoot: "/srv/acme/x" }), 1100);
    expect(reg.resolveForNewRun(tid("acme")).ok).toBe(false);

    // Recover: a successful op flips degraded back off.
    fake.setFail(false);
    const ok2 = await reg.reconfigure(makeConfig("acme", { fsRoot: "/srv/acme/v2" }), 2000);
    expect(ok2.ok).toBe(true);
    const newRun = reg.resolveForNewRun(tid("acme"));
    expect(newRun.ok).toBe(true);
    if (newRun.ok) expect(newRun.value.fsRoot).toBe("/srv/acme/v2");
  });

  it("a successful hydrate clears degraded so resolveForNewRun works", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);

    fake.setFail(true);
    await reg.register(makeConfig("acme", { fsRoot: "/srv/acme/x" }), 1100);
    expect(reg.resolveForNewRun(tid("acme")).ok).toBe(false);

    fake.setFail(false);
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(true);
    expect(reg.resolveForNewRun(tid("acme")).ok).toBe(true);
  });
});

describe("redis tenant registry — hydrate rejects corrupt records without a partial commit", () => {
  it("rejects a garbage record, preserves the prior snapshot, and does not report a Redis outage", async () => {
    const fake = createInMemoryRedisFake();
    // Seed one valid record (round-tripped through a real register) + garbage.
    const seedReg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await seedReg.register(makeConfig("good"), 1000);
    fake.store.set(`${TENANT_KEY_PREFIX}bad`, "{not json");

    let dead = 0;
    const logger = {
      info: () => {},
      warn: () => { throw new Error("logger unavailable"); },
      error: () => {},
    };
    const reg = createRedisTenantRegistry(
      fake.redis,
      fake.pubsub,
      { onRedisDead: () => { dead += 1; } },
      logger,
    );
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(false);
    if (!hydrated.ok) expect(hydrated.error.kind).toBe("config-invalid");
    expect(dead).toBe(0); // corruption is not a Redis outage
    expect(reg.snapshot().entries.size).toBe(0); // valid sibling was not partially committed
  });

  it("rejects a record with an unknown/missing status discriminant (fail-closed)", async () => {
    const fake = createInMemoryRedisFake();
    const seedReg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await seedReg.register(makeConfig("good"), 1000);
    // Structurally valid config but with a bogus status — must be treated as corrupt.
    fake.store.set(
      `${TENANT_KEY_PREFIX}weird`,
      JSON.stringify({
        status: "frobnicated",
        id: "weird",
        team: "t",
        keycloakClientMapping: { realm: "fugue", clientId: "c", agentClientIdsByDag: {} },
        fsRoot: "/srv/weird",
        dagsRoot: "/dags/weird",
        secretsRef: "vault://weird",
        admission: { maxConcurrentRuns: 1, maxQueuedRuns: 1 },
        eagerPin: false,
      }),
    );
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(false);
    if (!hydrated.ok) expect(hydrated.error.kind).toBe("config-invalid");
    expect(reg.snapshot().entries.size).toBe(0);
  });

  it("rejects duplicate active team ownership without committing a partial snapshot", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("prior"), 1000);
    fake.store.set(`${TENANT_KEY_PREFIX}a`, JSON.stringify({ ...validRaw("a"), team: "shared" }));
    fake.store.set(`${TENANT_KEY_PREFIX}b`, JSON.stringify({ ...validRaw("b"), team: "shared" }));

    const hydrated = await reg.hydrate();

    expect(hydrated.ok).toBe(false);
    if (!hydrated.ok) expect(hydrated.error.kind).toBe("config-invalid");
    expect([...reg.snapshot().entries.keys()]).toEqual([tid("prior")]);
  });

  it("round-trips a deregistered record through hydrate (status:deregistered + tombstone)", async () => {
    const fake = createInMemoryRedisFake();
    const seedReg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await seedReg.register(makeConfig("acme"), 1000);
    await seedReg.deregister(tid("acme"), 1500);

    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(true);
    // Deregistered tenant is retained but resolves fail-closed.
    expect(reg.lookup(tid("acme")).ok).toBe(false);
    const entry = reg.snapshot().entries.get(tid("acme"));
    expect(entry?.status).toBe("deregistered");
    if (entry?.status === "deregistered") expect(entry.deregisteredAt).toBe(1500);
  });

  // ── Per-field corrupt-record branches (parse-don't-validate boundary) ──
  // Any malformed persisted field aborts the whole hydrate before commit. A
  // structurally valid sibling is not installed from a partial scan, and a
  // corruption verdict never fires the Redis-outage hook.
  const validRaw = (id: string): Record<string, unknown> => ({
    status: "active",
    id,
    team: `${id}-team`,
    keycloakClientMapping: { realm: "fugue", clientId: `${id}-client`, agentClientIdsByDag: { "lead-desk": `${id}-agent` } },
    fsRoot: `/srv/${id}`,
    dagsRoot: `/dags/${id}`,
    secretsRef: `vault://${id}/secrets`,
    admission: { maxConcurrentRuns: 4, maxQueuedRuns: 8 },
    eagerPin: false,
  });

  const expectCorruptHydrate = async (key: string, raw: unknown): Promise<void> => {
    const fake = createInMemoryRedisFake();
    const seedReg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await seedReg.register(makeConfig("good"), 1000);
    fake.store.set(`${TENANT_KEY_PREFIX}${key}`, JSON.stringify(raw));

    let dead = 0;
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub, { onRedisDead: () => { dead += 1; } });
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(false);
    if (!hydrated.ok) expect(hydrated.error.kind).toBe("config-invalid");
    expect(dead).toBe(0);
    expect(reg.snapshot().entries.size).toBe(0);
  };

  it("rejects a record whose secretsRef is blank or non-string", async () => {
    await expectCorruptHydrate("blank-ref", { ...validRaw("blank-ref"), secretsRef: "   " });
    await expectCorruptHydrate("num-ref", { ...validRaw("num-ref"), secretsRef: 42 });
  });

  it("rejects a deregistered record missing its numeric deregisteredAt tombstone", async () => {
    // status:deregistered with no `deregisteredAt` (or a non-numeric one) is corrupt.
    await expectCorruptHydrate("no-tomb", { ...validRaw("no-tomb"), status: "deregistered" });
    await expectCorruptHydrate("str-tomb", { ...validRaw("str-tomb"), status: "deregistered", deregisteredAt: "soon" });
  });

  it("rejects a record with a non-string value in agentClientIdsByDag", async () => {
    await expectCorruptHydrate("bad-agent", {
      ...validRaw("bad-agent"),
      keycloakClientMapping: { realm: "fugue", clientId: "c", agentClientIdsByDag: { "lead-desk": 99 } },
    });
  });

  it("rejects a record that coerces a non-string team / realm / clientId / fsRoot", async () => {
    // Guards the boundary against `String(42)` → "42" silently round-tripping a
    // malformed scalar as a valid-looking field.
    await expectCorruptHydrate("num-team", { ...validRaw("num-team"), team: 7 });
    await expectCorruptHydrate("num-realm", {
      ...validRaw("num-realm"),
      keycloakClientMapping: { realm: 7, clientId: "c", agentClientIdsByDag: {} },
    });
    await expectCorruptHydrate("num-client", {
      ...validRaw("num-client"),
      keycloakClientMapping: { realm: "fugue", clientId: 7, agentClientIdsByDag: {} },
    });
    await expectCorruptHydrate("num-root", { ...validRaw("num-root"), fsRoot: 7 });
    await expectCorruptHydrate("num-dags-root", { ...validRaw("num-dags-root"), dagsRoot: 7 });
  });

  it("rejects a record whose admission limits are non-numbers (never coerce via Number(...))", async () => {
    // A non-number admission limit must skip-as-corrupt, NOT coerce: `Number("5")`
    // → 5, `Number(true)` → 1, `Number(null)` → 0 would silently round-trip a
    // malformed value as a valid-looking ceiling. Parity with the string-field
    // guards above (parse-don't-validate boundary).
    await expectCorruptHydrate("str-conc", { ...validRaw("str-conc"), admission: { maxConcurrentRuns: "5", maxQueuedRuns: 8 } });
    await expectCorruptHydrate("bool-conc", { ...validRaw("bool-conc"), admission: { maxConcurrentRuns: true, maxQueuedRuns: 8 } });
    await expectCorruptHydrate("null-queue", { ...validRaw("null-queue"), admission: { maxConcurrentRuns: 4, maxQueuedRuns: null } });
    await expectCorruptHydrate("arr-queue", { ...validRaw("arr-queue"), admission: { maxConcurrentRuns: 4, maxQueuedRuns: [] } });
    await expectCorruptHydrate("missing-queue", { ...validRaw("missing-queue"), admission: { maxConcurrentRuns: 4 } });
  });

  it("rejects a record whose teamsBotAppId is not an application id", async () => {
    await expectCorruptHydrate("num-bot", { ...validRaw("num-bot"), teamsBotAppId: 7 });
    await expectCorruptHydrate("null-bot", { ...validRaw("null-bot"), teamsBotAppId: null });
    await expectCorruptHydrate("bad-bot", { ...validRaw("bad-bot"), teamsBotAppId: "fugue-bot" });
  });

  it("rejects a record whose eagerPin is a non-boolean (never truthy-coerce)", async () => {
    // eagerPin is the authoritative pin source (AD-7): idleEvict/isIdleEvictable
    // consume it TRUTHILY, so a coercion like `Boolean(o.eagerPin)` would turn the
    // string "false" into a pinned-forever worker. The guard must skip-as-corrupt,
    // not coerce. The "false" case specifically pins the dangerous Boolean("false")
    // → true regression.
    await expectCorruptHydrate("str-pin", { ...validRaw("str-pin"), eagerPin: "false" });
    await expectCorruptHydrate("num-pin", { ...validRaw("num-pin"), eagerPin: 1 });
  });
});

describe("redis tenant registry — probe-recovery clears the write-leg latch (FR-022 regression)", () => {
  it("markRedisDegraded(false) re-opens resolveForNewRun even with NO intervening successful write", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    // Healthy baseline: a NEW run resolves.
    expect(reg.resolveForNewRun(tid("acme")).ok).toBe(true);

    // Force a WRITE failure → latches `writeDegraded` (the write leg of the gate).
    fake.setFail(true);
    const down = await reg.register(makeConfig("acme", { fsRoot: "/srv/acme/x" }), 1100);
    expect(down.ok).toBe(false);
    if (!down.ok) expect(down.error.kind).toBe("redis-unavailable");
    // The write-leg latch now fails NEW-run resolution closed.
    const stillDown = reg.resolveForNewRun(tid("acme"));
    expect(stillDown.ok).toBe(false);
    if (!stillDown.ok) expect(stillDown.error.kind).toBe("redis-unavailable");

    // SIMULATE PROBE RECOVERY with NO successful write in between — the fake is
    // still failing, so no write can have cleared `writeDegraded`. Against the old
    // code (where a probe-recovery did NOT touch the write leg) this would STAY err
    // forever; the fix clears BOTH legs on a probe-confirmed recovery.
    reg.markRedisDegraded(false);
    const recovered = reg.resolveForNewRun(tid("acme"));
    expect(recovered.ok).toBe(true);
    // It still serves the last-known in-memory config (the write that failed never
    // advanced memory, so fsRoot is the original).
    if (recovered.ok) expect(recovered.value.fsRoot).toBe("/srv/acme");
  });

  it("markRedisDegraded(true) re-closes the new-run gate", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    expect(reg.resolveForNewRun(tid("acme")).ok).toBe(true);

    // A probe-asserted outage closes the gate without any registry write.
    reg.markRedisDegraded(true);
    const closed = reg.resolveForNewRun(tid("acme"));
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.kind).toBe("redis-unavailable");

    // …and a probe-confirmed recovery re-opens it.
    reg.markRedisDegraded(false);
    expect(reg.resolveForNewRun(tid("acme")).ok).toBe(true);
  });
});

describe("redis tenant registry — concurrent cross-tenant register both survive (RMW race fix)", () => {
  it("two concurrent register() for DIFFERENT tenants both land in the snapshot", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);

    // Fire both registers concurrently. Each register is a read-modify-write of the
    // shared in-memory `registry`; the `serializeMutation` chain must make the second
    // commit read the FIRST's committed map so neither tenant is dropped. The fake's
    // `set`/`publish` are async (microtask boundaries at each `await` in
    // `persistAndAnnounce`), so without serialization both would snapshot the same
    // empty base and the second commit would clobber the first.
    const [a, b] = await Promise.all([
      reg.register(makeConfig("acme"), 1000),
      reg.register(makeConfig("globex"), 1000),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);

    // BOTH tenants survive in the in-memory view and resolve.
    const snap = reg.snapshot();
    expect(snap.entries.has(tid("acme"))).toBe(true);
    expect(snap.entries.has(tid("globex"))).toBe(true);
    expect(reg.lookup(tid("acme")).ok).toBe(true);
    expect(reg.lookup(tid("globex")).ok).toBe(true);

    // …and both were persisted + announced.
    expect(fake.store.has(`${TENANT_KEY_PREFIX}acme`)).toBe(true);
    expect(fake.store.has(`${TENANT_KEY_PREFIX}globex`)).toBe(true);
    expect(fake.published.length).toBe(2);
  });
});

describe("redis tenant registry — concurrent hydration", () => {
  it("cannot replace a successful registration with a stale scan snapshot", async () => {
    const fake = createInMemoryRedisFake();
    const seed = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await seed.register(makeConfig("seed"), 1000);

    let scanStarted!: () => void;
    let releaseScan!: () => void;
    const started = new Promise<void>((resolve) => { scanStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseScan = resolve; });
    const delayedRedis = {
      ...fake.redis,
      async scan(pattern: string, cursor?: string) {
        const staleSnapshot = await fake.redis.scan(pattern, cursor);
        scanStarted();
        await release;
        return staleSnapshot;
      },
    };
    const registry = createRedisTenantRegistry(delayedRedis, fake.pubsub);

    const hydration = registry.hydrate();
    await started;
    const registration = registry.register(makeConfig("concurrent"), 2000);
    releaseScan();

    const [hydrated, registered] = await Promise.all([hydration, registration]);
    expect(hydrated.ok).toBe(true);
    expect(registered.ok).toBe(true);
    expect([...registry.snapshot().entries.keys()].sort()).toEqual([
      tid("concurrent"),
      tid("seed"),
    ]);
  });
});

describe("redis tenant registry — hardDelete (grace-window purge, FR-030)", () => {
  /**
   * `hardDelete` is a compare-and-delete: it takes the tombstone the caller
   * observed, not a bare id. Tenants are therefore deregistered (tombstoned)
   * first — the real purge order — and the live tombstone is read back from the
   * snapshot so the comparison is against exactly what the registry committed.
   */
  const tombstoneOf = (reg: { snapshot: () => TenantRegistry }, id: string): DeregisteredTenantConfig => {
    const entry = reg.snapshot().entries.get(tid(id));
    if (entry === undefined || entry.status !== "deregistered") {
      throw new Error(`expected a deregistered tombstone for '${id}'`);
    }
    return entry;
  };
  /** A tombstone for a tenant the registry has never heard of. */
  const ghostTombstone = (id: string): DeregisteredTenantConfig => ({
    ...makeConfig(id),
    status: "deregistered",
    deregisteredAt: 1,
  });
  const acquirePurge = async (
    reg: ReturnType<typeof createRedisTenantRegistry>,
    tombstone: DeregisteredTenantConfig,
  ) => {
    const begun = await reg.beginPurge(tombstone);
    if (!begun.ok || begun.value.kind !== "acquired") {
      throw new Error("expected purge lease acquisition");
    }
    return begun.value.lease;
  };

  it("(a) hardDelete on an ABSENT tenant is an idempotent no-op (no del/publish)", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    const res = await reg.beginPurge(ghostTombstone("ghost"));
    expect(res).toEqual({ ok: true, value: { kind: "superseded" } });
    // Nothing written, nothing announced — the early-return short-circuits all I/O.
    expect(fake.store.size).toBe(0);
    expect(fake.published.length).toBe(0);
    expect(reg.snapshot().entries.has(tid("ghost"))).toBe(false);
  });

  it("(b) hardDelete on a PRESENT tenant removes the key, publishes deregistered, drops it from memory", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    expect(fake.store.has(`${TENANT_KEY_PREFIX}acme`)).toBe(true);
    const tombstone = tombstoneOf(reg, "acme");
    fake.published.length = 0;

    const lease = await acquirePurge(reg, tombstone);
    const res = await reg.hardDelete(lease);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toBe("deleted");
    // The fugue:tenants:<id> key is removed from the backing store.
    expect(fake.store.has(`${TENANT_KEY_PREFIX}acme`)).toBe(false);
    // A `deregistered` event is announced so subscribers re-read and observe absence.
    expect(fake.published.length).toBe(1);
    expect(fake.published[0]!.channel).toBe(TENANT_EVENTS_CHANNEL);
    expect(JSON.parse(fake.published[0]!.message)).toEqual({ kind: "deregistered", tenant: "acme" });
    // Gone from the in-memory view entirely (NOT a tombstone — hard delete).
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(false);
    expect(reg.lookup(tid("acme")).ok).toBe(false);
    // The post-hardDelete registry uses the same runtime-read-only facade as
    // every other transition: neither the record nor its entries expose mutation.
    expect(Object.isFrozen(reg.snapshot())).toBe(true);
    const exposed = reg.snapshot().entries as Map<TenantId, ActiveTenantConfig>;
    expect(exposed.set).toBeUndefined();
    expect(() => exposed.set(tid("forged"), makeConfig("forged"))).toThrow();
  });

  it("(c) a del failure fails closed and does NOT advance the in-memory view", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    const tombstone = tombstoneOf(reg, "acme");

    // Force Redis down AFTER acquiring the fence; the del now fails.
    const lease = await acquirePurge(reg, tombstone);
    fake.setFail(true);
    const res = await reg.hardDelete(lease);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    // Memory NOT advanced — the tombstone is still retained (mirrors the register/
    // deregister "in-memory view NOT advanced on failure" assertions).
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(true);
    expect(tombstoneOf(reg, "acme").deregisteredAt).toBe(1500);
  });

  it("(c') a publish failure (del landed, event did not) also fails closed, memory NOT advanced", async () => {
    const fake = createInMemoryRedisFake();
    // Seed a PRESENT tenant through a working registry first (so register's own
    // publish succeeds), then build the registry-under-test with a pubsub whose
    // publish ALWAYS fails — and hydrate it from the seeded store so the tenant is
    // present in memory. This isolates the hardDelete publish-failure leg (del lands
    // against the shared fake store, the announce does not). Mirrors the register
    // publish-failure test's flaky-pubsub wrapper.
    const seedReg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await seedReg.register(makeConfig("acme"), 1000);
    await seedReg.deregister(tid("acme"), 1500);

    const flakyPubsub = {
      publish: async () => ({ ok: false as const, error: { kind: "redis-unavailable" as const, operation: "publish" } }),
      subscribe: fake.pubsub.subscribe,
    };
    const reg = createRedisTenantRegistry(fake.redis, flakyPubsub);
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(true);
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(true);

    const lease = await acquirePurge(reg, tombstoneOf(reg, "acme"));
    const res = await reg.hardDelete(lease);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    // The in-memory view is NOT advanced even though the del landed — fail-closed
    // keeps memory consistent with a delete that didn't fully announce.
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(true);
    expect(tombstoneOf(reg, "acme").deregisteredAt).toBe(1500);
  });

  it("(d) a Redis client that THROWS on del is caught and converted to fail-closed (never propagates)", async () => {
    // A backing fake to seed a present tenant, then a throwing del to drive the
    // catch branch (mirrors the throwing-client pattern used for register).
    const seedFake = createInMemoryRedisFake();
    const seedReg = createRedisTenantRegistry(seedFake.redis, seedFake.pubsub);
    await seedReg.register(makeConfig("acme"), 1000);
    await seedReg.deregister(tid("acme"), 1500);

    const throwingRedis = {
      get: seedFake.redis.get,
      set: seedFake.redis.set,
      del: async () => { throw new Error("ECONNRESET"); },
      scan: seedFake.redis.scan,
      setNx: seedFake.redis.setNx,
      sAdd: seedFake.redis.sAdd,
      sRem: seedFake.redis.sRem,
      sMembers: seedFake.redis.sMembers,
      compareAndDelete: seedFake.redis.compareAndDelete,
    };
    let dead = 0;
    // Re-hydrate a registry from the seeded store so the tenant is PRESENT in memory,
    // then point its del at the throwing client.
    const reg = createRedisTenantRegistry(throwingRedis, seedFake.pubsub, { onRedisDead: () => { dead += 1; } });
    const hydrated = await reg.hydrate();
    expect(hydrated.ok).toBe(true);
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(true);

    const lease = await acquirePurge(reg, tombstoneOf(reg, "acme"));
    const res = await reg.hardDelete(lease);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("redis-unavailable");
    expect(dead).toBe(1);
    // Memory NOT advanced — the throw is caught, converted, and the tenant remains.
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(true);
  });

  it("(e) refuses revival while a purge lease fences destructive work", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    const observed = tombstoneOf(reg, "acme");
    const lease = await acquirePurge(reg, observed);

    const revival = await reg.register(makeConfig("acme"), 2000);
    expect(revival.ok).toBe(false);

    const res = await reg.hardDelete(lease);
    expect(res).toEqual({ ok: true, value: "deleted" });
    expect(fake.store.has(`${TENANT_KEY_PREFIX}acme`)).toBe(false);
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(false);
  });

  it("(e') every transition is refused while the lease is held, naming its own operation, with no write or event", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    const lease = await acquirePurge(reg, tombstoneOf(reg, "acme"));
    const storedBefore = new Map(fake.store);
    const publishedBefore = fake.published.length;
    const snapshotBefore = reg.snapshot();

    const refusal = (noun: string) => ({
      ok: false,
      error: { kind: "tenant-config-invalid", message: `tenant 'acme' is being purged; ${noun} must retry` },
    });
    expect<unknown>(await reg.register(makeConfig("acme"), 2000)).toEqual(refusal("registration"));
    expect<unknown>(await reg.deregister(tid("acme"), 2000)).toEqual(refusal("deregistration"));
    expect<unknown>(await reg.reconfigure(makeConfig("acme", { eagerPin: true }), 2000)).toEqual(refusal("reconfiguration"));

    expect(fake.store).toEqual(storedBefore);
    expect(fake.published.length).toBe(publishedBefore);
    expect(reg.snapshot()).toBe(snapshotBefore);
    await reg.releasePurge(lease);
  });

  it("(f) release after partial work permits revival and invalidates the old tombstone", async () => {
    const fake = createInMemoryRedisFake();
    const reg = createRedisTenantRegistry(fake.redis, fake.pubsub);
    await reg.register(makeConfig("acme"), 1000);
    await reg.deregister(tid("acme"), 1500);
    const observed = tombstoneOf(reg, "acme");
    const lease = await acquirePurge(reg, observed);
    await reg.releasePurge(lease);

    await reg.register(makeConfig("acme"), 2000);
    await reg.deregister(tid("acme"), 2500);

    const res = await reg.beginPurge(observed);
    expect(res).toEqual({ ok: true, value: { kind: "superseded" } });
    expect(reg.snapshot().entries.has(tid("acme"))).toBe(true);
    expect(tombstoneOf(reg, "acme").deregisteredAt).toBe(2500);
  });
});
