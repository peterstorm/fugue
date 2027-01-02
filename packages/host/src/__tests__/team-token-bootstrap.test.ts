import { describe, expect, it } from "bun:test";
import { markTeam } from "../domain/auth.js";
import { parseTeamTokensBootstrap } from "../domain/team-token-seed.js";
import { parseDigestKeySuffix, digestKeySuffix, tokenDigestsOf, UNKEYED_POSTURE } from "../domain/token-digest.js";
import type { TokenDigest } from "../domain/token-digest.js";
import { seedTeamTokenIntoStore } from "../adapters/team-token-bootstrap.js";
import { createInMemoryTokenStore, createRedisTokenStore, tokenStoreRedisOf } from "../adapters/token-store.js";
import { fakeRedis } from "./fixtures/host-boot-fakes.js";
import { teamToken } from "./fixtures/team-token.js";
import { tid } from "./fixtures/tenant-id.js";
import { hostErrorMessage } from "./fixtures/host-error-message.js";

const HEX_A = "a".repeat(64);
const HMAC_A = `hmac-sha256:test-1:${HEX_A}`;

describe("declarative team-token digest seeds (#238)", () => {
  it("parses raw tokens and digest objects in the same bootstrap map", () => {
    const raw = teamToken("raw-team");
    const parsed = parseTeamTokensBootstrap(
      "tokens.json",
      JSON.stringify({
        alpha: raw,
        beta: { digest: HEX_A, label: "Beta token", createdAt: 1234 },
        gamma: { digest: HMAC_A },
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect<unknown>(parsed.value.map((seed) => [seed.team, seed.kind])).toEqual([["alpha", "token"], ["beta", "digest"], ["gamma", "digest"]]);
    const beta = parsed.value[1]!;
    if (beta.kind === "digest") {
      expect(beta.label).toBe("Beta token");
      expect(beta.createdAt).toBe(1234);
      expect(digestKeySuffix(beta.digest)).toBe(HEX_A);
    }
    const gamma = parsed.value[2]!;
    if (gamma.kind === "digest") expect(digestKeySuffix(gamma.digest)).toBe(HMAC_A);
  });

  it("refuses malformed digest seeds without echoing the value", () => {
    const bad = [
      { alpha: "not-a-token" },
      { alpha: { digest: "not-a-digest" } },
      { alpha: { digest: HEX_A.toUpperCase() } },
      { alpha: { digest: HEX_A, label: "" } },
      { alpha: { digest: HEX_A, createdAt: -1 } },
      { alpha: { digest: HEX_A, extra: true } },
      { alpha: { digest: HEX_A }, beta: { digest: HEX_A } },
    ];
    for (const value of bad) {
      const parsed = parseTeamTokensBootstrap("tokens.json", JSON.stringify(value));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(hostErrorMessage(parsed.error)).not.toContain(HEX_A);
    }
  });

  it("seeds a digest record into the Redis store, resolves the raw token, and is idempotent", async () => {
    const fake = fakeRedis();
    const tenant = tid("default");
    const store = createRedisTokenStore(tokenStoreRedisOf(fake.redis), tenant, UNKEYED_POSTURE);
    const token = teamToken("alpha");
    const [digest] = tokenDigestsOf(UNKEYED_POSTURE, tenant, token);
    const seed = { kind: "digest" as const, team: markTeam("alpha"), digest };

    const first = await seedTeamTokenIntoStore(store, seed, () => 1000);
    expect(first.ok).toBe(true);
    const resolved = await store.resolve(token);
    expect<unknown>(resolved.ok && resolved.value).toEqual({ team: "alpha", label: "alpha token (bootstrap)", createdAt: 1000 });

    const second = await seedTeamTokenIntoStore(store, seed, () => 2000);
    expect(second.ok).toBe(true);
    const again = await store.resolve(token);
    expect(again.ok && again.value?.createdAt).toBe(1000);
    const listed = await store.listTeams();
    expect(listed.ok && listed.value.length).toBe(1);
  });

  it("rotates a team's digest and refuses a digest held by another team", async () => {
    const fake = fakeRedis();
    const tenant = tid("default");
    const store = createRedisTokenStore(tokenStoreRedisOf(fake.redis), tenant, UNKEYED_POSTURE);
    const oldToken = teamToken("alpha-old");
    const newToken = teamToken("alpha-new");
    const otherToken = teamToken("beta");
    const oldDigest = tokenDigestsOf(UNKEYED_POSTURE, tenant, oldToken)[0] as TokenDigest;
    const newDigest = tokenDigestsOf(UNKEYED_POSTURE, tenant, newToken)[0] as TokenDigest;

    expect((await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("alpha"), digest: oldDigest }, () => 1)).ok).toBe(true);
    expect((await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("alpha"), digest: newDigest }, () => 2)).ok).toBe(true);
    expect((await store.resolve(oldToken)).ok && (await store.resolve(oldToken))).toEqual({ ok: true, value: null });
    const rotated = await store.resolve(newToken);
    expect(rotated.ok && rotated.value?.team === markTeam("alpha")).toBe(true);

    const collision = await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("beta"), digest: newDigest }, () => 3);
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(hostErrorMessage(collision.error)).toContain("already held");
    const betaResolved = await store.resolve(otherToken);
    if (betaResolved.ok) expect(betaResolved.value).toBeNull();
  });

  it("leaves a team's old token in place when a colliding digest seed is refused", async () => {
    const store = createRedisTokenStore(tokenStoreRedisOf(fakeRedis().redis), tid("default"), UNKEYED_POSTURE);
    const tenant = tid("default");
    const alphaToken = teamToken("alpha");
    const betaToken = teamToken("beta");
    const alphaDigest = tokenDigestsOf(UNKEYED_POSTURE, tenant, alphaToken)[0] as TokenDigest;
    const betaDigest = tokenDigestsOf(UNKEYED_POSTURE, tenant, betaToken)[0] as TokenDigest;
    expect((await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("alpha"), digest: alphaDigest }, () => 1)).ok).toBe(true);
    expect((await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("beta"), digest: betaDigest }, () => 2)).ok).toBe(true);
    const collision = await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("beta"), digest: alphaDigest }, () => 3);
    expect(collision.ok).toBe(false);
    const betaResolved = await store.resolve(betaToken);
    expect(betaResolved.ok && betaResolved.value?.team === markTeam("beta")).toBe(true);
  });

  it("refuses a digest the store's posture cannot read", async () => {
    const fake = fakeRedis();
    const tenant = tid("default");
    const store = createRedisTokenStore(tokenStoreRedisOf(fake.redis), tenant, UNKEYED_POSTURE);
    const digest = parseDigestKeySuffix(HMAC_A);
    expect(digest).toBeDefined();
    const seeded = await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("alpha"), digest: digest! }, () => 1);
    expect(seeded.ok).toBe(false);
    if (!seeded.ok) expect(seeded.error.kind).toBe("config-invalid");
  });

  it("refuses digest seeding on a store that only digests raw tokens", async () => {
    const store = createInMemoryTokenStore();
    const digest = parseDigestKeySuffix(HEX_A);
    const seeded = await seedTeamTokenIntoStore(store, { kind: "digest", team: markTeam("alpha"), digest: digest! }, () => 1);
    expect(seeded.ok).toBe(false);
    if (!seeded.ok) expect(hostErrorMessage(seeded.error)).toContain("cannot seed");
  });
});
