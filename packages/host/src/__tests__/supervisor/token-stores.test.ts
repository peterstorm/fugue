/**
 * The supervisor's team-token stores (ADR-0113): every store it opens digests
 * under the host's posture, the platform store's posture is reported at boot
 * (a warning when unkeyed: the Redis is shared by every tenant), and
 * declarative bootstrap reconciles seeded tokens against digesting stores —
 * a re-seed moves a legacy record rather than duplicating it, and a rotation
 * leaves no older digest behind.
 */

import { describe, expect, it } from "bun:test";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { createRedisTokenStore, tokenStoreRedisOf } from "../../adapters/token-store.js";
import { markTeam, type TokenGrant } from "../../domain/auth.js";
import type { HostError } from "../../domain/host-error.js";
import { tenantId, type TenantId } from "../../domain/tenant-id.js";
import { UNKEYED_POSTURE, type TokenDigestPosture } from "../../domain/token-digest.js";
import type { RedisPort } from "../../ports.js";
import { runBootstrap } from "../../supervisor/bootstrap/run-bootstrap.js";
import { createInMemoryRedisFake, createRedisTenantRegistry } from "../../supervisor/registry/redis-registry-adapter.js";
import { openSupervisorTokenStores } from "../../supervisor/token-stores.js";
import { createCapturingLogger, createInMemoryRedis } from "../acceptance/support/identity-fakes.js";
import { teamToken, testKeyring } from "../fixtures/team-token.js";

const tenantOf = (raw: string): TenantId => {
  const parsed = tenantId(raw);
  if (!parsed.ok) throw new Error(`tenant id '${raw}'`);
  return parsed.value;
};

const PLATFORM = tenantOf("platform");
const ALPHA = tenantOf("alpha");
const KEYED: TokenDigestPosture = { kind: "keyed", keyring: testKeyring("k1", { k1: new Uint8Array(32).fill(9) }), legacyRead: true };
const TOKEN = teamToken("alpha-seeded");
const ROTATED = teamToken("alpha-rotated");

const world = () => {
  const memory = createInMemoryRedis();
  const redis = memory.redis as RedisPort;
  const tokenKeys = (tenant: TenantId) => memory.entries(`fugue:${tenant}:tokens:`).map((e) => e.key.slice(`fugue:${tenant}:tokens:`.length));
  return { memory, redis, tokenKeys };
};

const grantOf = (team: string): TokenGrant => ({ team: markTeam(team), label: `${team} label`, createdAt: 1 });

describe("openSupervisorTokenStores", () => {
  it("opens every store under the keyed posture, each tenant's digests its own, and reports the posture at info", async () => {
    const { redis, tokenKeys } = world();
    const logger = createCapturingLogger();
    const stores = await openSupervisorTokenStores(KEYED, redis, PLATFORM, logger);

    expect((await stores.platform.store("alpha", TOKEN, grantOf("alpha"))).ok).toBe(true);
    expect((await stores.tenant(ALPHA).store("alpha", TOKEN, grantOf("alpha"))).ok).toBe(true);

    const [platformKey] = tokenKeys(PLATFORM);
    const [alphaKey] = tokenKeys(ALPHA);
    expect(platformKey).toStartWith("hmac-sha256:k1:");
    expect(alphaKey).toStartWith("hmac-sha256:k1:");
    expect(platformKey).not.toBe(alphaKey);
    expect(stores.platform.posture).toBe(KEYED);
    expect(logger.lines.some((l) => l.level === "info" && l.msg.includes("HMAC-SHA256 under kid 'k1'"))).toBe(true);
    expect(logger.lines.some((l) => l.level === "warn")).toBe(false);
  });

  it("warns at boot when unkeyed: the supervisor's Redis holds every tenant's tokens", async () => {
    const { redis } = world();
    const logger = createCapturingLogger();
    await openSupervisorTokenStores(UNKEYED_POSTURE, redis, PLATFORM, logger);
    expect(logger.lines.find((l) => l.msg.includes("unkeyed SHA-256"))?.level).toBe("warn");
  });
});

describe("declarative bootstrap over the supervisor's digesting stores", () => {
  const silentLog = { info: () => {}, warn: () => {}, error: () => {} };
  const tenantConfig = {
    id: "alpha",
    team: "alpha",
    keycloakClientMapping: { realm: "fugue", clientId: "alpha-c", agentClientIdsByDag: {} },
    fsRoot: "/srv/alpha",
    dagsRoot: "/dags/alpha",
    secretsRef: "/run/secrets/alpha.env",
    admission: { maxConcurrentRuns: 2, maxQueuedRuns: 4 },
    eagerPin: false,
  };
  const noFile = (p: string): Result<string, HostError> => err({ kind: "config-invalid", message: `bootstrap file '${p}' unreadable` });

  const bootstrap = async (redis: RedisPort, token: string) => {
    const stores = await openSupervisorTokenStores(KEYED, redis, PLATFORM, silentLog);
    const fake = createInMemoryRedisFake();
    const registry = createRedisTenantRegistry(fake.redis, fake.pubsub, {}, silentLog);
    const r = await runBootstrap(
      { registry, platformTokenStore: stores.platform, tenantTokenStore: stores.tenant, now: () => 1_000, readFile: noFile, logger: silentLog },
      { tenantsInline: JSON.stringify([tenantConfig]), teamTokensInline: JSON.stringify({ alpha: token }) },
    );
    if (!r.ok) throw new Error(`bootstrap failed: ${r.error.kind}`);
    return stores;
  };

  it("re-seeding a token stored before the keyring moves it to the keyed digest in both stores, leaving one record each", async () => {
    const { redis, tokenKeys } = world();
    for (const tenant of [PLATFORM, ALPHA]) {
      const legacy = createRedisTokenStore(tokenStoreRedisOf(redis), tenant, UNKEYED_POSTURE);
      expect((await legacy.store("alpha", TOKEN, grantOf("alpha"))).ok).toBe(true);
    }

    const stores = await bootstrap(redis, TOKEN);

    for (const tenant of [PLATFORM, ALPHA]) {
      const keys = tokenKeys(tenant);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toStartWith("hmac-sha256:k1:");
    }
    expect((await stores.platform.resolve(TOKEN))).toEqual(ok(expect.objectContaining({ team: "alpha" })));
  });

  it("a rotated seed replaces the token in both stores and leaves no older digest behind", async () => {
    const { redis, tokenKeys } = world();
    await bootstrap(redis, TOKEN);
    const stores = await bootstrap(redis, ROTATED);

    for (const tenant of [PLATFORM, ALPHA]) expect(tokenKeys(tenant)).toHaveLength(1);
    expect(await stores.platform.resolve(TOKEN)).toEqual(ok(null));
    expect(await stores.tenant(ALPHA).resolve(TOKEN)).toEqual(ok(null));
    expect(await stores.tenant(ALPHA).resolve(ROTATED)).toEqual(ok(expect.objectContaining({ team: "alpha" })));
  });
});
