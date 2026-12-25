/**
 * The keyed team-token store (ADR-0113): HMAC writes, dual read with migrate on
 * use, the races a move can meet (a concurrent first use, a revoke on either
 * side of it), and the boot census.
 *
 * The scenarios are one contract, run over the in-memory Redis and, when
 * REDIS_URL is set, a live Redis: the guarded transaction is a WATCH/MULTI
 * on a real server, so "two concurrent first uses commit once" is proven
 * against the real thing there. Interleavings are forced with a hook that runs
 * one operation to completion at a chosen command of another.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { err } from "@fuguejs/framework";
import { createRedisTokenStore, reportTokenStoreAtBoot, tokenStoreRedisOf, type TokenStoreRedis } from "../adapters/token-store.js";
import { createRedisConnectivity } from "../adapters/redis-connectivity.js";
import type { TeamTokenShaped, TokenGrant } from "../domain/auth.js";
import { markTeam } from "../domain/auth.js";
import { redisUnavailable } from "../domain/host-error.js";
import { tenantId, type TenantId } from "../domain/tenant-id.js";
import { digestKeySuffix, tokenDigestsOf, UNKEYED_POSTURE, type TokenDigestPosture } from "../domain/token-digest.js";
import type { RedisPort } from "../ports.js";
import { purgeTenantKeyspace } from "../supervisor/lifecycle/purge-keyspace.js";
import { createCapturingLogger, type CapturingLogger } from "./acceptance/support/capturing-sinks.js";
import { createInMemoryRedis } from "./acceptance/support/in-memory-redis.js";
import { teamToken, testKeyring } from "./fixtures/team-token.js";

// ── Fixtures ────────────────────────────────────────────────────────────────

/** A kid's key is fixed by its name, so one kid digests alike in every keyring that holds it. */
const keyOfKid = (kid: string): Uint8Array => new Uint8Array(32).fill(kid.charCodeAt(kid.length - 1));

const keyed = (active: string, kids: readonly string[], legacyRead = true): TokenDigestPosture => ({
  kind: "keyed",
  keyring: testKeyring(active, Object.fromEntries(kids.map((kid) => [kid, keyOfKid(kid)]))),
  legacyRead,
});

const K1 = keyed("k1", ["k1"]);
const K2_AFTER_K1 = keyed("k2", ["k1", "k2"]);

const grantOf = (team: string): TokenGrant => ({ team: markTeam(team), label: `${team} label`, createdAt: 1_000 });

const TOKEN_A = teamToken("alpha");
const TOKEN_B = teamToken("beta");
const TOKEN_C = teamToken("gamma");

/** The Redis key a store bound to `tenant` keeps `token`'s record under, for the posture's active digest. */
const tokenKeyOf = (tenant: TenantId, posture: TokenDigestPosture, token: TeamTokenShaped): string =>
  `fugue:${tenant}:tokens:${digestKeySuffix(tokenDigestsOf(posture, tenant, token)[0])}`;

const teamKeyOf = (tenant: TenantId, team: string): string => `fugue:${tenant}:teams:${team}`;

/** One world: a Redis the store runs over, its tenant, and every string key under the tenant as it stands. */
type World = {
  readonly redis: TokenStoreRedis;
  readonly tenant: TenantId;
  readonly keys: () => Promise<ReadonlyMap<string, string>>;
};

const tokenKeysOf = (keys: ReadonlyMap<string, string>, tenant: TenantId): readonly string[] =>
  [...keys.keys()].filter((key) => key.startsWith(`fugue:${tenant}:tokens:`)).sort();

const teamRecordOf = (keys: ReadonlyMap<string, string>, tenant: TenantId, team: string): unknown => {
  const json = keys.get(teamKeyOf(tenant, team));
  return json === undefined ? undefined : JSON.parse(json);
};

/**
 * `redis` with one command replaced: `replacement` receives the command's
 * arguments and the real command, bound to the adapter. A Proxy keeps every
 * other command, and the adapter's own `this`, exactly as they are.
 */
const overriding = <M extends keyof TokenStoreRedis>(
  redis: TokenStoreRedis,
  method: M,
  replacement: (args: Parameters<TokenStoreRedis[M]>, real: (...args: Parameters<TokenStoreRedis[M]>) => unknown) => unknown,
): TokenStoreRedis =>
  new Proxy(redis, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (prop !== method || typeof value !== "function") return value;
      const real = (...args: Parameters<TokenStoreRedis[M]>) => (value as (...a: unknown[]) => unknown).apply(target, args);
      return async (...args: Parameters<TokenStoreRedis[M]>) => replacement(args, real);
    },
  });

/** `redis` where the first call of `method` matching `when` runs `run` to completion before it proceeds. */
const interleaved = <M extends keyof TokenStoreRedis>(
  redis: TokenStoreRedis,
  method: M,
  when: (args: Parameters<TokenStoreRedis[M]>) => boolean,
  run: () => Promise<unknown>,
): TokenStoreRedis => {
  let fired = false;
  return overriding(redis, method, async (args, real) => {
    if (!fired && when(args)) {
      fired = true;
      await run();
    }
    return real(...args);
  });
};

/** `redis` with one command answering a Redis failure, every time. */
const failing = (redis: TokenStoreRedis, method: keyof TokenStoreRedis): TokenStoreRedis =>
  overriding(redis, method, () => err(redisUnavailable(`test: ${String(method)} down`)));

const resolved = async (redis: TokenStoreRedis, tenant: TenantId, posture: TokenDigestPosture, token: TeamTokenShaped, logger?: CapturingLogger) => {
  const r = await createRedisTokenStore(redis, tenant, posture, logger).resolve(token);
  if (!r.ok) throw new Error(`resolve failed: ${r.error.kind}`);
  return r.value;
};

const stored = async (redis: TokenStoreRedis, tenant: TenantId, posture: TokenDigestPosture, team: string, token: TeamTokenShaped) => {
  const r = await createRedisTokenStore(redis, tenant, posture).store(team, token, grantOf(team));
  if (!r.ok) throw new Error(`store failed: ${r.error.kind}`);
};

const migratedLines = (logger: CapturingLogger) => logger.lines.filter((l) => l.msg.includes("Migrated a team-token record"));

// ── The contract ───────────────────────────────────────────────────────────

const runMigrationContract = (newWorld: () => Promise<World>): void => {
  it("a keyed store writes only HMAC records, per tenant, never the SHA-256 digest", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, K1, "team-a", TOKEN_A);
    const at = await keys();
    expect(tokenKeysOf(at, tenant)).toEqual([tokenKeyOf(tenant, K1, TOKEN_A)]);
    expect(tokenKeyOf(tenant, K1, TOKEN_A)).toContain(":tokens:hmac-sha256:k1:");
    expect(teamRecordOf(at, tenant, "team-a")).toEqual({ hash: digestKeySuffix(tokenDigestsOf(K1, tenant, TOKEN_A)[0]), grant: grantOf("team-a") });
    expect(await resolved(redis, tenant, K1, TOKEN_A)).toEqual(grantOf("team-a"));
  });

  it("a legacy SHA-256 record authenticates and moves to the active digest on its first use, once", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    const logger = createCapturingLogger();

    expect(await resolved(redis, tenant, K1, TOKEN_A, logger)).toEqual(grantOf("team-a"));
    const after = await keys();
    expect(tokenKeysOf(after, tenant)).toEqual([tokenKeyOf(tenant, K1, TOKEN_A)]);
    expect(JSON.parse(after.get(tokenKeyOf(tenant, K1, TOKEN_A))!)).toEqual(grantOf("team-a"));
    expect(teamRecordOf(after, tenant, "team-a")).toEqual({
      hash: digestKeySuffix(tokenDigestsOf(K1, tenant, TOKEN_A)[0]),
      retired: [digestKeySuffix(tokenDigestsOf(UNKEYED_POSTURE, tenant, TOKEN_A)[0])],
      grant: grantOf("team-a"),
    });

    expect(await resolved(redis, tenant, K1, TOKEN_A, logger)).toEqual(grantOf("team-a"));
    expect(await keys()).toEqual(after);
    expect(migratedLines(logger)).toHaveLength(1);
  });

  it("a rotation moves a record from the old kid to the new one and retires every older digest", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, K1, "team-a", TOKEN_A);
    expect(await resolved(redis, tenant, K2_AFTER_K1, TOKEN_A)).toEqual(grantOf("team-a"));
    const after = await keys();
    expect(tokenKeysOf(after, tenant)).toEqual([tokenKeyOf(tenant, K2_AFTER_K1, TOKEN_A)]);
    const record = teamRecordOf(after, tenant, "team-a") as { hash: string; retired: string[] };
    expect(record.hash).toStartWith("hmac-sha256:k2:");
    expect(record.retired).toContain(digestKeySuffix(tokenDigestsOf(K1, tenant, TOKEN_A)[0]));
    expect(record.retired).toContain(digestKeySuffix(tokenDigestsOf(UNKEYED_POSTURE, tenant, TOKEN_A)[0]));
  });

  it("concurrent first uses of one legacy token all authenticate and commit the move exactly once", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    const logger = createCapturingLogger();

    const answers = await Promise.all(Array.from({ length: 8 }, () => resolved(redis, tenant, K1, TOKEN_A, logger)));

    for (const answer of answers) expect(answer).toEqual(grantOf("team-a"));
    const after = await keys();
    expect(tokenKeysOf(after, tenant)).toEqual([tokenKeyOf(tenant, K1, TOKEN_A)]);
    expect((teamRecordOf(after, tenant, "team-a") as { hash: string }).hash).toStartWith("hmac-sha256:k1:");
    expect(migratedLines(logger)).toHaveLength(1);
  });

  it("a use that finds the team record already moved finishes the move: the old record is deleted", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    // The first use moves the record but cannot delete the old copy.
    const firstUse = () => resolved(failing(redis, "del"), tenant, K1, TOKEN_A);
    // The second use read the token records before the first use moved them,
    // and reads the team record after.
    const secondUse = interleaved(redis, "get", ([key]) => key === teamKeyOf(tenant, "team-a"), firstUse);

    expect(await resolved(secondUse, tenant, K1, TOKEN_A)).toEqual(grantOf("team-a"));
    expect(tokenKeysOf(await keys(), tenant)).toEqual([tokenKeyOf(tenant, K1, TOKEN_A)]);
  });

  it("a record its team record does not name is left in place, still authenticates, and is reported", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    const other = JSON.stringify({ hash: digestKeySuffix(tokenDigestsOf(UNKEYED_POSTURE, tenant, TOKEN_B)[0]), grant: grantOf("team-a") });
    await redis.set(teamKeyOf(tenant, "team-a"), other);
    const before = await keys();
    const logger = createCapturingLogger();

    expect(await resolved(redis, tenant, K1, TOKEN_A, logger)).toEqual(grantOf("team-a"));
    expect(await keys()).toEqual(before);
    expect(logger.lines.some((l) => l.level === "warn" && l.msg.includes("does not name"))).toBe(true);
  });

  it("a revoke that a move overtakes still deletes every copy of the token", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    // The revoke has read the team record (naming SHA-256) when the move commits.
    const racing = interleaved(redis, "sRem", () => true, () => resolved(redis, tenant, K1, TOKEN_A));

    const revoked = await createRedisTokenStore(racing, tenant, K1).revoke("team-a");

    expect(revoked.ok).toBe(true);
    expect(tokenKeysOf(await keys(), tenant)).toEqual([]);
    expect((await keys()).has(teamKeyOf(tenant, "team-a"))).toBe(false);
    expect(await resolved(redis, tenant, K1, TOKEN_A)).toBeNull();
  });

  it("revoking a moved team deletes the older copy a failed cleanup left behind, so the token stops authenticating", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    // The move commits but its delete of the SHA-256 copy fails: both copies stand.
    await resolved(failing(redis, "del"), tenant, K1, TOKEN_A);
    expect(tokenKeysOf(await keys(), tenant)).toHaveLength(2);

    expect((await createRedisTokenStore(redis, tenant, K1).revoke("team-a")).ok).toBe(true);

    expect(tokenKeysOf(await keys(), tenant)).toEqual([]);
    expect(await resolved(redis, tenant, K1, TOKEN_A)).toBeNull();
  });

  it("a later move keeps naming a copy under a kid since dropped, so revoke still deletes it", async () => {
    const { redis, tenant, keys } = await newWorld();
    const K0 = keyed("k0", ["k0"]);
    const K1_AFTER_K0 = keyed("k1", ["k0", "k1"]);
    const K2_WITHOUT_K0 = keyed("k2", ["k1", "k2"]);
    await stored(redis, tenant, K0, "team-a", TOKEN_A);
    // The move to k1 commits but its cleanup fails: the k0 copy stands.
    await resolved(failing(redis, "del"), tenant, K1_AFTER_K0, TOKEN_A);
    expect(tokenKeysOf(await keys(), tenant)).toContain(tokenKeyOf(tenant, K0, TOKEN_A));

    // k0 leaves the keyring, and the next use moves the record to k2.
    expect(await resolved(redis, tenant, K2_WITHOUT_K0, TOKEN_A)).toEqual(grantOf("team-a"));
    const record = teamRecordOf(await keys(), tenant, "team-a") as { hash: string; retired: string[] };
    expect(record.hash).toStartWith("hmac-sha256:k2:");
    expect(record.retired).toContain(digestKeySuffix(tokenDigestsOf(K0, tenant, TOKEN_A)[0]));

    expect((await createRedisTokenStore(redis, tenant, K2_WITHOUT_K0).revoke("team-a")).ok).toBe(true);
    expect(tokenKeysOf(await keys(), tenant)).toEqual([]);
    // Restoring k0's key does not bring the revoked token back.
    expect(await resolved(redis, tenant, keyed("k2", ["k0", "k2"]), TOKEN_A)).toBeNull();
  });

  it("finishing a move deletes every copy the team record names, including one under a kid the finishing host dropped", async () => {
    const { redis, tenant, keys } = await newWorld();
    const K0 = keyed("k0", ["k0"]);
    const K1_AFTER_K0 = keyed("k1", ["k0", "k1"]);
    const K1_ONLY = keyed("k1", ["k1"]);
    // A k0 record, and the SHA-256 copy a host before the keyring left behind.
    await stored(redis, tenant, K0, "team-a", TOKEN_A);
    await redis.set(tokenKeyOf(tenant, UNKEYED_POSTURE, TOKEN_A), JSON.stringify(grantOf("team-a")));
    // A host that still holds k0 moves the record to k1, but its cleanup fails.
    const firstUse = () => resolved(failing(redis, "del"), tenant, K1_AFTER_K0, TOKEN_A);
    // A host without k0 reads the SHA-256 copy before that move, and the team
    // record after it: it finishes the move, over the record's retired list.
    const secondUse = interleaved(redis, "get", ([key]) => key === teamKeyOf(tenant, "team-a"), firstUse);

    expect(await resolved(secondUse, tenant, K1_ONLY, TOKEN_A)).toEqual(grantOf("team-a"));
    expect(tokenKeysOf(await keys(), tenant)).toEqual([tokenKeyOf(tenant, K1_ONLY, TOKEN_A)]);
  });

  it("a move that a revoke overtakes writes nothing", async () => {
    const { redis, tenant, keys } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    // The move has read both records when the revoke runs to completion.
    const racing = interleaved(redis, "setAllIfValues", () => true, () => createRedisTokenStore(redis, tenant, K1).revoke("team-a"));

    await resolved(racing, tenant, K1, TOKEN_A);

    expect(tokenKeysOf(await keys(), tenant)).toEqual([]);
    expect((await keys()).has(teamKeyOf(tenant, "team-a"))).toBe(false);
    expect(await resolved(redis, tenant, K1, TOKEN_A)).toBeNull();
  });

  it("with legacy read off a SHA-256 record no longer authenticates, and the census counts it unreadable", async () => {
    const { redis, tenant } = await newWorld();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    await stored(redis, tenant, K1, "team-b", TOKEN_B);
    await stored(redis, tenant, keyed("k2", ["k2"]), "team-c", TOKEN_C);
    const posture = keyed("k2", ["k1", "k2"], false);

    expect(await resolved(redis, tenant, posture, TOKEN_A)).toBeNull();
    const census = await createRedisTokenStore(redis, tenant, posture).digestCensus();

    expect(census).toEqual({
      ok: true,
      value: { active: 1, awaiting: 1, unreadable: 1, byLabel: { sha256: 1, "hmac-sha256:k1": 1, "hmac-sha256:k2": 1 } },
    });
  });

  it("two tenants' stores give one token different records, and neither reads the other's", async () => {
    const { redis, tenant } = await newWorld();
    const other = (() => {
      const parsed = tenantId(`${tenant}-other`);
      if (!parsed.ok) throw new Error("other tenant id");
      return parsed.value;
    })();
    await stored(redis, tenant, K1, "team-a", TOKEN_A);
    expect(tokenKeyOf(tenant, K1, TOKEN_A).split(":").at(-1)).not.toBe(tokenKeyOf(other, K1, TOKEN_A).split(":").at(-1));
    expect(await resolved(redis, other, K1, TOKEN_A)).toBeNull();
    await purgeTenantKeyspace(redis as unknown as RedisPort, other);
  });
};

// ── Worlds ─────────────────────────────────────────────────────────────────

const freshTenant = (prefix: string): TenantId => {
  const parsed = tenantId(`${prefix}-${crypto.randomUUID()}`);
  if (!parsed.ok) throw new Error("test tenant id");
  return parsed.value;
};

describe("the keyed token store over the in-memory Redis", () => {
  runMigrationContract(async () => {
    const memory = createInMemoryRedis();
    const tenant = freshTenant("tok");
    return {
      redis: tokenStoreRedisOf(memory.redis as RedisPort),
      tenant,
      keys: async () => new Map(memory.entries(`fugue:${tenant}:`).map(({ key, value }) => [key, value])),
    };
  });
});

const liveRedisUrl = process.env.REDIS_URL;

describe.skipIf(liveRedisUrl === undefined)("the keyed token store over a live Redis", () => {
  const opened: { readonly redis: RedisPort; readonly tenant: TenantId; readonly disconnect: () => Promise<void> }[] = [];

  afterAll(async () => {
    for (const { redis, tenant } of opened) await purgeTenantKeyspace(redis, tenant);
    for (const { disconnect } of opened) await disconnect();
  });

  runMigrationContract(async () => {
    if (liveRedisUrl === undefined) throw new Error("REDIS_URL unset");
    const connected = await createRedisConnectivity(liveRedisUrl);
    if (!connected.ok) throw new Error(`Redis test connection failed: ${connected.error.kind}`);
    const { redis, disconnect } = connected.value;
    const tenant = freshTenant("tok-live");
    opened.push({ redis, tenant, disconnect });
    return {
      redis: tokenStoreRedisOf(redis),
      tenant,
      // Every token and team record under the tenant (the string keys; the
      // team index is a SET), by SCAN on the test's own connection. A failed
      // SCAN or GET fails the row: a key left out would let an "absent"
      // assertion pass vacuously.
      keys: async () => {
        const found = new Map<string, string>();
        for (const pattern of [`fugue:${tenant}:tokens:*`, `fugue:${tenant}:teams:*`]) {
          let cursor = "0";
          do {
            const page = await redis.scan(pattern, cursor);
            if (!page.ok) throw new Error(`scan failed: ${page.error.kind}`);
            for (const key of page.value.keys) {
              const value = await redis.get(key);
              if (!value.ok) throw new Error(`get failed: ${value.error.kind}`);
              if (value.value !== null) found.set(key, value.value);
            }
            cursor = page.value.cursor;
          } while (cursor !== "0");
        }
        return found;
      },
    };
  });
});

// ── Adapter edges (in-memory only) ─────────────────────────────────────────

describe("the keyed token store's edges", () => {
  const world = () => {
    const memory = createInMemoryRedis();
    return { memory, redis: tokenStoreRedisOf(memory.redis as RedisPort), tenant: freshTenant("edge") };
  };

  it("an unknown token issues the same reads as a known one: every digest the posture reads", async () => {
    const { redis, tenant } = world();
    await stored(redis, tenant, K2_AFTER_K1, "team-a", TOKEN_A);
    const gets: string[] = [];
    const counting = overriding(redis, "get", (args, real) => {
      gets.push(args[0]);
      return real(...args);
    });
    await resolved(counting, tenant, K2_AFTER_K1, TOKEN_A);
    const known = gets.splice(0);
    await resolved(counting, tenant, K2_AFTER_K1, TOKEN_B);
    expect(known).toHaveLength(3);
    expect(gets).toHaveLength(3);
  });

  it("a corrupt grant fails the lookup, naming the digest's scheme and kid but never its hex", async () => {
    const { redis, tenant } = world();
    await redis.set(tokenKeyOf(tenant, K1, TOKEN_A), "{not json");
    const r = await createRedisTokenStore(redis, tenant, K1).resolve(TOKEN_A);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const message = JSON.stringify(r.error);
    expect(message).toContain("hmac-sha256:k1");
    expect(message).not.toContain(tokenKeyOf(tenant, K1, TOKEN_A).split(":").at(-1)!);
  });

  it("a migration failure never fails the lookup: the token still authenticates under its older digest", async () => {
    const { redis, tenant, memory } = world();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    const logger = createCapturingLogger();
    expect(await resolved(failing(redis, "setAllIfValues"), tenant, K1, TOKEN_A, logger)).toEqual(grantOf("team-a"));
    expect(memory.entries(`fugue:${tenant}:tokens:`).map((e) => e.key)).toEqual([tokenKeyOf(tenant, UNKEYED_POSTURE, TOKEN_A)]);
    expect(logger.lines.some((l) => l.level === "warn" && l.msg.includes("stays under its older digest"))).toBe(true);
  });

  it("a migration that throws never fails the lookup", async () => {
    const { redis, tenant } = world();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    const throwing = overriding(redis, "setAllIfValues", () => {
      throw new Error("connection reset");
    });
    expect(await resolved(throwing, tenant, K1, TOKEN_A)).toEqual(grantOf("team-a"));
  });

  it("revoke gives up, with an error, when the team record keeps changing under it", async () => {
    const { redis, tenant } = world();
    await stored(redis, tenant, K1, "team-a", TOKEN_A);
    const neverSettles = overriding(redis, "compareAndDelete", () => ({ ok: true, value: false }));
    const r = await createRedisTokenStore(neverSettles, tenant, K1).revoke("team-a");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r.error)).toContain("kept changing");
  });

  it("reports the posture and the census at boot, warning for unreadable records", async () => {
    const { redis, tenant } = world();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    const posture = keyed("k1", ["k1"], false);
    const logger = createCapturingLogger();
    await reportTokenStoreAtBoot(createRedisTokenStore(redis, tenant, posture), logger, "warn");
    expect(logger.lines.map((l) => l.level)).toEqual(["info", "warn"]);
    expect(logger.lines[0]!.msg).toContain("HMAC-SHA256 under kid 'k1'");
    expect(logger.lines[1]!.msg).toContain("1 of 1 team-token records are under a digest this host does not read");
  });

  it("a census that cannot be read is a boot warning, never a failure", async () => {
    const { redis, tenant } = world();
    const logger = createCapturingLogger();
    await reportTokenStoreAtBoot(createRedisTokenStore(failing(redis, "sMembers"), tenant, K1), logger, "warn");
    expect(logger.lines.at(-1)).toMatchObject({ level: "warn", msg: expect.stringContaining("Could not count") });
  });

  it("an unkeyed posture is logged at the level the caller names", async () => {
    const { redis, tenant } = world();
    const logger = createCapturingLogger();
    await reportTokenStoreAtBoot(createRedisTokenStore(redis, tenant, UNKEYED_POSTURE), logger, "warn");
    expect(logger.lines[0]).toMatchObject({ level: "warn", msg: expect.stringContaining("unkeyed SHA-256") });
  });

  it.each([
    ["corrupt", "{not json"],
    ["absent", undefined],
  ])("a %s team record leaves a legacy record in place: the token authenticates, and the store is unchanged", async (_label, teamJson) => {
    const { redis, tenant, memory } = world();
    await stored(redis, tenant, UNKEYED_POSTURE, "team-a", TOKEN_A);
    if (teamJson === undefined) await redis.del(teamKeyOf(tenant, "team-a"));
    else await redis.set(teamKeyOf(tenant, "team-a"), teamJson);
    const before = memory.entries(`fugue:${tenant}:`);
    const logger = createCapturingLogger();

    expect(await resolved(redis, tenant, K1, TOKEN_A, logger)).toEqual(grantOf("team-a"));

    expect(memory.entries(`fugue:${tenant}:`)).toEqual(before);
    expect(logger.lines.some((l) => l.level === "warn")).toBe(true);
  });

  it("refuses, at wiring, a Redis port without the guarded transaction", () => {
    const { memory } = world();
    const { setAllIfValues: _dropped, ...withoutTransaction } = memory.redis;
    expect(() => tokenStoreRedisOf(withoutTransaction as RedisPort)).toThrow(/setAllIfValues/);
  });
});
