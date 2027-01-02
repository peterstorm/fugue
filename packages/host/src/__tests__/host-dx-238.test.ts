import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { nodeId } from "@fuguejs/framework";
import type { LlmRequest } from "@fuguejs/framework";
import { parseHostConfig } from "../domain/config.js";
import { AUTO_LOADED_ENV_FILES, createHostLlmClient, envFileGuardFailure, planHostLlm } from "../entrypoint-wiring.js";
import { createHost } from "../host.js";
import { createRedisTokenStore, tokenStoreRedisOf } from "../adapters/token-store.js";
import { digestKeySuffix, tokenDigestsOf, UNKEYED_POSTURE } from "../domain/token-digest.js";
import { fakeGit, fakeInfra, fakeLoader, fakeRedis, makeConfigOnEphemeralPort, testLogger } from "./fixtures/host-boot-fakes.js";
import { teamToken } from "./fixtures/team-token.js";
import { tid } from "./fixtures/tenant-id.js";

const baseEnv = {
  REDIS_URL: "redis://localhost:6379",
  ADMIN_TOKEN: "test-admin-token-long-enough",
};

const configOf = (provider: "none" | "stub") => {
  const result = parseHostConfig({ ...baseEnv, DAGS_LOCAL_PATH: "/tmp/dags", LLM_PROVIDER: provider });
  if (!result.ok) throw new Error(`invalid test config: ${result.error.kind}`);
  return result.value;
};

const toolsSchema = z.object({ ok: z.boolean() });

describe("host DX: zero-ceremony config and offline LLM providers (#238)", () => {
  it("boots with DAGS_LOCAL_PATH and LLM_PROVIDER none or stub without dummy keys", () => {
    expect(parseHostConfig({ ...baseEnv, DAGS_LOCAL_PATH: "/tmp/dags", LLM_PROVIDER: "none" }).ok).toBe(true);
    expect(parseHostConfig({ ...baseEnv, DAGS_LOCAL_PATH: "/tmp/dags", LLM_PROVIDER: "stub" }).ok).toBe(true);
    expect(parseHostConfig({ ...baseEnv, LLM_PROVIDER: "none" }).ok).toBe(false);
    const blankUrl = parseHostConfig({ ...baseEnv, DAGS_LOCAL_PATH: "/tmp/dags", DAGS_REPO_URL: "   ", LLM_PROVIDER: "none" });
    expect(blankUrl.ok).toBe(true);
    if (blankUrl.ok) expect(blankUrl.value.DAGS_REPO_URL).toBe("   ");
  });

  it("plans and builds the none and stub clients", async () => {
    expect(planHostLlm(configOf("none"))).toEqual({ provider: "none" });
    expect(planHostLlm(configOf("stub"))).toEqual({ provider: "stub" });

    const none = await createHostLlmClient(configOf("none"));
    const request: LlmRequest<{ a: string }> = {
      system: "s",
      user: "u",
      model: "m",
      schema: z.object({ a: z.string() }),
      nodeId: nodeId("n"),
    };
    const denied = await none.sendStructured(request);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.kind).toBe("node-crash");
      if (denied.error.kind === "node-crash") {
        expect(denied.error.retriability).toBe("non-retriable");
        expect(denied.error.message).toContain("LLM_PROVIDER is 'none'");
      }
    }
  });

  it("synthesizes a schema-valid deterministic answer with zero token usage", async () => {
    const stub = await createHostLlmClient(configOf("stub"));
    const schema = z.object({
      kind: z.enum(["alpha", "beta"]),
      count: z.number().int().min(2),
      name: z.string().min(4),
      email: z.string().email(),
      items: z.array(z.object({ id: z.string(), flag: z.boolean() })),
    });
    const result = await stub.sendStructured({ system: "s", user: "u", model: "m", schema, nodeId: nodeId("n") });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(schema.safeParse(result.value.output).success).toBe(true);
      expect(result.value.rawText).toBe(JSON.stringify(result.value.output));
      expect(result.value.tokensIn).toBe(0);
      expect(result.value.tokensOut).toBe(0);
    }
    const tools = await stub.sendWithTools(
      { system: "s", user: "u", model: "m", tools: [], schema: toolsSchema, nodeId: nodeId("n") },
      {} as never,
    );
    expect(tools.ok && tools.value.output).toEqual({ ok: false });
  });

  it("reports a schema no minimal value satisfies as a stub crash", async () => {
    const stub = await createHostLlmClient(configOf("stub"));
    const result = await stub.sendStructured({
      system: "s",
      user: "u",
      model: "m",
      schema: z.string().regex(/^never$/),
      nodeId: nodeId("n"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("node-crash");
  });

  it("refuses a caller directory's .env unless --no-env-file or --env-file was passed", () => {
    expect(AUTO_LOADED_ENV_FILES).toContain(".env");
    const onlyEnv = (path: string) => path === "/app/.env";
    expect(envFileGuardFailure("/app", ["--no-env-file"], () => true)).toBeUndefined();
    expect(envFileGuardFailure("/app", ["--env-file=.env.production"], () => true)).toBeUndefined();
    expect(envFileGuardFailure("/app", [], () => false)).toBeUndefined();
    const refused = envFileGuardFailure("/app", [], onlyEnv);
    expect(refused).toContain(".env");
    expect(refused).toContain("/app");
    expect(refused).toContain("--no-env-file");
    expect(refused).toContain("--env-file");
  });
});

describe("host DX: declarative team-token seeding in the single-tenant host (#238)", () => {
  it("seeds raw and digest maps at boot and serves the seeded token", async () => {
    const token = teamToken("alpha");
    const tenant = tid("default");
    const digest = digestKeySuffix(tokenDigestsOf(UNKEYED_POSTURE, tenant, token)[0]!);
    const cases: ReadonlyArray<{ provider: "none" | "stub"; value: unknown }> = [
      { provider: "none", value: token },
      { provider: "stub", value: { digest } },
    ];
    for (const entry of cases) {
      const redis = fakeRedis();
      const config = makeConfigOnEphemeralPort({
        DAGS_REPO_URL: undefined,
        DAGS_LOCAL_PATH: "/tmp/test-dags",
        LLM_PROVIDER: entry.provider,
        ANTHROPIC_API_KEY: undefined,
        TEAM_TOKENS_BOOTSTRAP: JSON.stringify({ alpha: entry.value }),
      });
      const booted = await createHost({
        config,
        git: fakeGit(),
        loader: fakeLoader(),
        redis: redis.port,
        sharedInfra: fakeInfra(redis.redis),
        logger: testLogger(),
      });
      if (!booted.ok) throw new Error(`host boot failed: ${booted.error.kind}`);
      try {
        const store = createRedisTokenStore(tokenStoreRedisOf(redis.redis), tenant, UNKEYED_POSTURE);
        const resolved = await store.resolve(token);
        expect(resolved.ok).toBe(true);
        if (resolved.ok && resolved.value !== null) {
          expect<unknown>(resolved.value.team).toBe("alpha");
          expect(resolved.value.label).toBe("alpha token (bootstrap)");
        }
      } finally {
        await booted.value.shutdown();
      }
    }
  });

  it("refuses a malformed bootstrap before binding", async () => {
    const redis = fakeRedis();
    const config = makeConfigOnEphemeralPort({
      DAGS_LOCAL_PATH: "/tmp/test-dags",
      LLM_PROVIDER: "none",
      TEAM_TOKENS_BOOTSTRAP: JSON.stringify({ alpha: { digest: "not-a-digest" } }),
    });
    const booted = await createHost({
      config,
      git: fakeGit(),
      loader: fakeLoader(),
      redis: redis.port,
      sharedInfra: fakeInfra(redis.redis),
      logger: testLogger(),
    });
    expect(booted.ok).toBe(false);
    if (!booted.ok) expect(booted.error.kind).toBe("config-invalid");
  });
});
