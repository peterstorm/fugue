import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHostConfig } from "../domain/config.js";
import {
  createHostLlmClient,
  createJsonConsoleLogger,
  closeInfrastructure,
  disconnectRedisClients,
  frameworkLoggerOver,
  hostLlmPricingModel,
  observabilityResource,
  planHostLlm,
  redisOperationFailure,
  redisUrlRedactions,
  resolveSiblingEntrypoint,
  warnIfRedisUnauthenticated,
  withObservability,
} from "../entrypoint-wiring.js";
import type { ObservabilitySeams } from "../adapters/observability.js";
import type { ObservabilityPlan, SampleRatio } from "../domain/observability-plan.js";
import { createFetchNode, DAG_INPUT, dagId, defineDagFromArray, gitSha, nodeId, ok, tokensOnly } from "@fuguejs/framework";
import type { CapabilityBroker, DagId, LlmClient, ScopedCapabilityHandle } from "@fuguejs/framework";
import { z } from "zod";
import { createDagExecutor, createRunContextFactory } from "../adapters/run-composition.js";
import { canonicalTeam } from "../domain/auth.js";
import { initCircuit } from "../domain/circuit-breaker.js";
import { initConcurrency } from "../domain/concurrency.js";
import type { RegisteredDag } from "../domain/registry.js";
import { createHost, type HostInstance } from "../host.js";
import type { RunDagDeps } from "../http/handlers/run-dag.js";
import type { BulkLoadResult, LoadResult, ModuleLoaderPort } from "../ports.js";
import { agentOf, DARK_ENTRA_LEG, NO_APP_ACCESS } from "./fixtures/delegation-fixtures.js";
import { catalogOf } from "./fixtures/identity-deployment-env.js";
import { admittedOf, handlesThrough, lifecycleFake } from "./fixtures/run-authority-fakes.js";
import { readyHostState, requestRun, runRouteApp } from "./fixtures/run-route.js";
import {
  fakeGit,
  fakeInfra,
  fakeLoader,
  fakeRedis,
  makeConfig,
  mkTenant,
  testLogger,
} from "./fixtures/host-boot-fakes.js";

/** The broker-minted LLM capability of the spend-meter rows: no base context holds it, the broker mints it per node. */
const METERED_LLM = "meteredBrokerLlm";

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    readonly meteredBrokerLlm: LlmClient;
  }
}

/** A promise plus its resolver — parks a node so a request stays in flight. */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const redisFailureTypePin = (): void => {
  // @ts-expect-error -- callers must explicitly supply configured secret spellings.
  redisOperationFailure("PING", new Error("secret-bearing diagnostic"));
};
void redisFailureTypePin;

const config = (provider: "anthropic" | "openai" | "azure" | "cli") => {
  const result = parseHostConfig({
    DAGS_REPO_URL: "https://github.com/test/dags.git",
    REDIS_URL: "redis://localhost:6379",
    ADMIN_TOKEN: "test-admin-token-long-enough",
    LLM_PROVIDER: provider,
    ANTHROPIC_API_KEY: "anthropic-key",
    OPENAI_API_KEY: "openai-key",
    AZURE_OPENAI_ENDPOINT: "https://example.openai.azure.com/",
    AZURE_OPENAI_DEPLOYMENT: "deployment-a",
    AZURE_OPENAI_MODEL: "gpt-4o-mini",
    AZURE_OPENAI_API_KEY: "azure-key",
    ...(provider === "cli"
      ? {
          CLI_LLM_DEFAULT_BACKEND: "claude",
          CLI_LLM_FALLBACK: "agy:gemini-2.5-pro,pi:openai/gpt-4o:low",
          CLI_LLM_TIMEOUT_MS: "30000",
        }
      : {}),
  });
  if (!result.ok) throw new Error("invalid test configuration");
  return result.value;
};

describe("createJsonConsoleLogger", () => {
  it("emits the shared JSON envelope through the selected sink", () => {
    const lines: string[] = [];
    const logger = createJsonConsoleLogger(
      {
        info: (line) => lines.push(`info:${line}`),
        warn: (line) => lines.push(`warn:${line}`),
        error: (line) => lines.push(`error:${line}`),
      },
      () => new Date("2026-08-20T05:00:00.000Z"),
    );

    logger.info("boot", { tenant: "acme" });
    expect(lines).toEqual([
      'info:{"level":"info","msg":"boot","tenant":"acme","ts":"2026-08-20T05:00:00.000Z"}',
    ]);
  });

  it("preserves level and message when contextual data is unserializable", () => {
    const lines: string[] = [];
    const logger = createJsonConsoleLogger(
      {
        info: (line) => lines.push(line),
        warn: (line) => lines.push(line),
        error: (line) => lines.push(line),
      },
      () => new Date("2026-08-20T05:00:00.000Z"),
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    logger.error("failed", cyclic);
    expect(JSON.parse(lines[0]!)).toEqual({
      level: "error",
      msg: "failed",
      ts: null,
      logSerializationError: "log payload could not be serialized",
    });
  });
});

describe("sibling entrypoint resolution", () => {
  it("resolves a compiled .js binary's sibling as .js and a source .ts run's sibling as .ts", () => {
    expect(resolveSiblingEntrypoint("/app/dist/main-supervisor.js", "worker-main")).toBe("/app/dist/worker-main.js");
    expect(resolveSiblingEntrypoint("/app/dist/main-thin-init.js", "main-supervisor")).toBe("/app/dist/main-supervisor.js");
    expect(resolveSiblingEntrypoint("/app/src/main-supervisor.ts", "worker-main")).toBe("/app/src/worker-main.ts");
    expect(resolveSiblingEntrypoint("/app/src/main-thin-init.ts", "main-supervisor")).toBe("/app/src/main-supervisor.ts");
  });
});

describe("Redis entrypoint cleanup", () => {
  it("attempts every quit and rejects with every cleanup failure", async () => {
    const attempted: string[] = [];

    const cleanup = disconnectRedisClients([
      {
        name: "command",
        quit: async () => {
          attempted.push("command");
          throw new Error("socket closed");
        },
      },
      {
        name: "subscriber",
        quit: async () => {
          attempted.push("subscriber");
          throw new Error("ACL denied");
        },
      },
    ]);

    await expect(cleanup).rejects.toThrow(
      "Redis disconnect failed: command: socket closed; subscriber: ACL denied",
    );
    expect(attempted).toEqual(["command", "subscriber"]);
  });

  it("preserves each original cleanup rejection as Error.cause", async () => {
    const original = new Error("socket closed");
    try {
      await disconnectRedisClients([{
        name: "command",
        quit: async () => { throw original; },
      }]);
      throw new Error("expected disconnect failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      if (!(error instanceof AggregateError)) return;
      expect(error.errors).toHaveLength(1);
      expect(error.errors[0]).toBeInstanceOf(Error);
      expect((error.errors[0] as Error).cause).toBe(original);
    }
  });

  it("still attempts later clients when an earlier quit throws synchronously", async () => {
    const attempted: string[] = [];

    await expect(disconnectRedisClients([
      {
        name: "command",
        quit: () => {
          attempted.push("command");
          throw new Error("sync failure");
        },
      },
      {
        name: "subscriber",
        quit: async () => {
          attempted.push("subscriber");
        },
      },
    ])).rejects.toThrow("Redis disconnect failed: command: sync failure");

    expect(attempted).toEqual(["command", "subscriber"]);
  });

  it("keeps Redis command diagnostics while redacting configured secrets", () => {
    const redisUrl = "redis://user:p%40ssword@redis:6379";
    const failure = redisOperationFailure(
      "GET fugue:key",
      new Error(`NOAUTH password p@ssword from ${redisUrl}`),
      redisUrlRedactions(redisUrl),
    );

    expect(failure).toEqual({
      kind: "redis-unavailable",
      operation: "GET fugue:key (NOAUTH password [redacted] from [redacted])",
    });
  });
});

describe("closeInfrastructure", () => {
  const logged: string[] = [];
  const logger = { error: (message: string) => { logged.push(message); } };

  it("does not make traces wait for the queue or Redis", async () => {
    const flushed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closing = closeInfrastructure({
      queueBackend: { close: () => release.promise },
      observability: { shutdown: async () => { flushed.resolve(); } },
      redis: { disconnect: () => release.promise },
    }, logger);
    await flushed.promise;
    release.resolve();
    await expect(closing).resolves.toBeUndefined();
  });

  it("rejects with Redis's own failure after everything has closed; a queue failure is only logged", async () => {
    const redisDown = new Error("Command timed out");
    let shutdowns = 0;
    await expect(closeInfrastructure({
      queueBackend: { close: async () => { throw new Error("queue gone"); } },
      observability: { shutdown: async () => { await Bun.sleep(5); shutdowns += 1; } },
      redis: { disconnect: async () => { throw redisDown; } },
    }, logger)).rejects.toBe(redisDown);
    expect(shutdowns).toBe(1);
    expect(logged).toEqual(["Failed to close HITL queue backend"]);
  });

  it("reports both when telemetry and Redis fail", async () => {
    const failures = [new Error("exporter gone"), new Error("Command timed out")];
    const failure = await closeInfrastructure({
      queueBackend: undefined,
      observability: { shutdown: async () => { throw failures[0]; } },
      redis: { disconnect: async () => { throw failures[1]; } },
    }, logger).then(() => undefined, (error: unknown) => error);
    expect((failure as AggregateError).errors).toEqual(failures);
  });
});

describe("the boot's Redis credential warning (#69)", () => {
  it("warns once, naming the host and not the URL, for a network Redis reached without a password", async () => {
    const logger = testLogger();
    await warnIfRedisUnauthenticated(logger, "redis://zqusrzq@redis.internal:6379/0");
    const warnings = logger.logs.filter((entry) => entry.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.msg).toContain("redis.internal");
    expect(warnings[0]?.msg).not.toContain("zqusrzq");
  });

  // Both binaries own a REDIS_URL, and each runs side effects on import, so
  // the wiring is pinned in their source: the warning is emitted right after
  // the config parse and before the Redis connect that can exit the process.
  it("is wired into both binaries between the config parse and the Redis connect", () => {
    for (const [entry, parse] of [["main.ts", "parseConfigOrExit(logger)"], ["main-supervisor.ts", "parseHostConfigOrExit(logger)"]] as const) {
      const source = readFileSync(join(import.meta.dir, "..", entry), "utf8");
      const main = source.slice(source.indexOf("const main = async"));
      const parsedAt = main.indexOf(`const config = ${parse};`);
      const warnedAt = main.indexOf("await warnIfRedisUnauthenticated(logger, config.REDIS_URL);");
      const connectedAt = main.indexOf("await connectRedisOrExit(config, logger)");
      expect([entry, parsedAt > -1 && parsedAt < warnedAt && warnedAt < connectedAt]).toEqual([entry, true]);
    }
  });

  it("stays silent for a password-bearing, loopback or unreadable REDIS_URL", async () => {
    const logger = testLogger();
    await warnIfRedisUnauthenticated(logger, "redis://default:secret@redis.internal:6379");
    await warnIfRedisUnauthenticated(logger, "redis://127.0.0.1:6379");
    await warnIfRedisUnauthenticated(logger, "/run/redis/redis.sock");
    await warnIfRedisUnauthenticated(logger, "redis://[not-an-address:6379");
    expect(logger.logs).toEqual([]);
  });
});

describe("host LLM entrypoint wiring", () => {
  it("plans OpenAI and Azure endpoints once for both entrypoints", () => {
    expect(planHostLlm(config("openai"))).toEqual({
      provider: "openai",
      apiKey: "openai-key",
      baseUrl: "https://api.openai.com/v1",
    });
    expect(planHostLlm(config("azure"))).toEqual({
      provider: "azure",
      apiKey: "azure-key",
      baseUrl: "https://example.openai.azure.com/openai/deployments/deployment-a",
      apiVersion: "2025-03-01-preview",
      deployment: "deployment-a",
      model: "gpt-4o-mini",
    });
  });

  it("binds Azure pricing to its fixed provider override", () => {
    expect<unknown>(hostLlmPricingModel(config("azure"))).toEqual({
      kind: "fixed",
      model: "gpt-4o-mini",
    });
    expect(hostLlmPricingModel(config("openai"))).toEqual({ kind: "request" });
    expect(hostLlmPricingModel(config("anthropic"))).toEqual({ kind: "request" });
  });

  it("keeps the Anthropic SDK behind the injected lazy loader", async () => {
    const notCalled = async (): Promise<never> => { throw new Error("not called"); };
    const fake: LlmClient = { sendStructured: notCalled, sendWithTools: notCalled };
    const keys: Array<string | undefined> = [];
    const client = await createHostLlmClient(config("anthropic"), async (apiKey) => {
      keys.push(apiKey);
      return fake;
    });

    expect(client).toBe(fake);
    expect(keys).toEqual(["anthropic-key"]);
  });

  it("plans, prices, and creates the CLI LLM client for LLM_PROVIDER=cli", async () => {
    const cliConfig = config("cli");
    expect(planHostLlm(cliConfig)).toEqual({
      provider: "cli",
      config: {
        defaultBackend: "claude",
        fallback: [
          { backend: "agy", model: "gemini-2.5-pro" },
          { backend: "pi", provider: "openai", model: "gpt-4o", thinking: "low" },
        ],
        timeoutMs: 30_000,
      },
    });
    expect(hostLlmPricingModel(cliConfig)).toEqual({ kind: "unpriced" });

    const client = await createHostLlmClient(cliConfig);
    expect(client.provider).toBe("cli");
    const toolRes = await client.sendWithTools(
      { system: "s", user: "u", model: "sonnet", tools: [], schema: z.object({}), nodeId: nodeId("n") },
      {} as never,
    );
    expect(toolRes.ok).toBe(false);
    if (!toolRes.ok) expect(toolRes.error).toMatchObject({ kind: "node-crash", retriability: "non-retriable" });
  });
});

describe("createHost broker-LLM composition", () => {
  let host: HostInstance | undefined;
  let socketPath: string | undefined;

  afterEach(async () => {
    if (host !== undefined) await host.shutdown();
    host = undefined;
    if (socketPath !== undefined && existsSync(socketPath)) rmSync(socketPath, { force: true });
    socketPath = undefined;
  });

  it("attempts every teardown step and rejects when shutdown is not clean", async () => {
    const redis = fakeRedis();
    const baseLogger = testLogger();
    let infrastructureCleanupCalls = 0;
    const logger = {
      ...baseLogger,
      info: (message: string, data?: Record<string, unknown>) => {
        if (message.startsWith("Shutdown initiated")) {
          throw new Error("shutdown logger unavailable");
        }
        baseLogger.info(message, data);
      },
    };
    socketPath = join(tmpdir(), `fugue-shutdown-${crypto.randomUUID()}.sock`);
    const booted = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: redis.port,
      sharedInfra: fakeInfra(redis.redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      onShutdown: async () => {
        infrastructureCleanupCalls += 1;
        throw new Error("Redis disconnect failed");
      },
    });
    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;

    const firstShutdown = host.shutdown();
    let firstFailure: unknown;
    try {
      await firstShutdown;
    } catch (error) {
      firstFailure = error;
    }
    expect(firstFailure).toBeInstanceOf(AggregateError);
    const failures = (firstFailure as AggregateError).errors as readonly Error[];
    expect(failures.map((failure) => failure.message)).toEqual([
      "Shutdown step failed: log shutdown start",
      "Infrastructure cleanup failed during shutdown — resources may be leaked: Redis disconnect failed",
    ]);
    expect(failures[0]?.cause).toBeInstanceOf(Error);
    expect((failures[0]?.cause as Error).message).toBe("shutdown logger unavailable");
    expect(failures[1]?.cause).toBeInstanceOf(Error);
    expect((failures[1]?.cause as Error).message).toBe("Redis disconnect failed");
    expect(infrastructureCleanupCalls).toBe(1);
    expect(host.server).toBeNull();

    const secondShutdown = host.shutdown();
    expect(secondShutdown).toBe(firstShutdown);
    await expect(secondShutdown).rejects.toBeInstanceOf(AggregateError);
    expect(infrastructureCleanupCalls).toBe(1);
    host = undefined;
  });

  it("waits for in-flight requests and warns when the drain deadline passes", async () => {
    // FR-060's drain is the difference between a rolling deploy and a dropped
    // request: shutdown must not stop the listener out from under work already
    // admitted. The timeout branch is the other half — an unbounded wait would
    // turn one stuck handler into a host that never exits, so the drain gives
    // up and says so rather than hanging silently.
    const gate = deferred<void>();
    const node = createFetchNode({
      id: "slow" as never,
      inputSchema: z.object({ query: z.string() }),
      outputSchema: z.object({ done: z.boolean() }),
      requires: [] as const,
      fetch: async () => { await gate.promise; return ok({ done: true }); },
    });
    const dag = defineDagFromArray({
      id: "drain-dag",
      nodes: [node],
      edges: [{ from: DAG_INPUT, to: "slow" }],
      outputNodeId: "slow",
    });
    const loaded: LoadResult = {
      id: dag.id as DagId,
      registration: {
        dag,
        inputSchema: z.object({ query: z.string() }),
        config: { timeoutMs: 30_000, maxConcurrent: 2 },
        meta: { description: "drain", version: "1.0.0" },
      },
      modulePath: "/tmp/test-dags/dags/eng/drain-dag/dag.ts",
      prompts: new Map(),
      team: "eng",
    };
    const loader: ModuleLoaderPort = {
      loadDagModule: async () => ok(loaded),
      discoverDagPaths: async () => ok([loaded.modulePath]),
      loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [loaded], errors: [] }),
    };
    const redis = fakeRedis();
    const logger = testLogger();
    const hostConfig = makeConfig({ DRAIN_TIMEOUT_MS: "1000" });
    socketPath = join(tmpdir(), `fugue-drain-${crypto.randomUUID()}.sock`);
    const booted = await createHost({
      config: hostConfig,
      git: fakeGit(),
      loader,
      redis: redis.port,
      sharedInfra: fakeInfra(redis.redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
    });
    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;

    // Fire the request and DO NOT await it — the handler parks inside the node.
    const inFlight = fetch("http://uds.fugue.internal/dags/drain-dag/run", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hostConfig.ADMIN_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: "go" }),
      unix: socketPath,
    } as RequestInit & { unix: string }).catch(() => undefined);

    // Wait until the request has actually taken a concurrency slot; without
    // this the drain loop would find nothing in flight and prove nothing.
    const admittedBy = Date.now() + 5_000;
    while (host.getConcurrency().global.current === 0 && Date.now() < admittedBy) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(host.getConcurrency().global.current).toBeGreaterThan(0);

    const shutdownStartedAt = Date.now();
    await host.shutdown();
    const drainedFor = Date.now() - shutdownStartedAt;

    // It WAITED (rather than stopping the listener immediately) …
    expect(drainedFor).toBeGreaterThanOrEqual(1_000);
    // … and it gave up rather than waiting forever, naming what is still stuck.
    const warning = logger.logs.find((entry) =>
      entry.level === "warn" && entry.msg.startsWith("Drain timeout"),
    );
    expect(warning).toBeDefined();
    expect(warning?.msg).toContain("requests still in-flight");

    host = undefined;
    gate.resolve();
    await inFlight;
  }, 20_000);

  it("warns and leaves HITL off when a notifier is configured with no queue backend", async () => {
    // A transport is necessary but NOT sufficient. Booting with a webhook and
    // no queue would otherwise look configured while every `humanReview` DAG
    // silently answered 501 — so the boot log has to say which half is missing.
    // Distinct from the no-transport-at-all case, which is a silent, expected
    // opt-out and must NOT warn.
    const redis = fakeRedis();
    const logger = testLogger();
    socketPath = join(tmpdir(), `fugue-hitl-noqueue-${crypto.randomUUID()}.sock`);
    const booted = await createHost({
      config: makeConfig({ TEAMS_WEBHOOK_URL: "https://example.invalid/hook", TEAMS_WEBHOOK_TEAM: "acme" }),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: redis.port,
      sharedInfra: fakeInfra(redis.redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
      // queueBackend deliberately omitted.
    });
    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;

    expect(logger.logs).toContainEqual(expect.objectContaining({
      level: "warn",
      msg: "A HITL notifier is configured but no queue backend was wired — HITL is disabled",
    }));
    // The enabled-path line must NOT have been logged.
    expect(logger.logs.some((entry) => entry.msg.startsWith("HITL durable run engine enabled")))
      .toBe(false);
  });

  it("stays silent about HITL when no notifier transport is configured at all", async () => {
    const redis = fakeRedis();
    const logger = testLogger();
    socketPath = join(tmpdir(), `fugue-hitl-none-${crypto.randomUUID()}.sock`);
    const booted = await createHost({
      config: makeConfig(),
      git: fakeGit(),
      loader: fakeLoader(),
      redis: redis.port,
      sharedInfra: fakeInfra(redis.redis),
      logger,
      tenant: mkTenant("acme"),
      bind: { unix: socketPath },
    });
    expect(booted.ok).toBe(true);
    if (!booted.ok) return;
    host = booted.value;

    expect(logger.logs.some((entry) => entry.msg.includes("HITL"))).toBe(false);
  });
});

describe("the sync route meters a broker-minted LLM against the run's spend budget", () => {
  /**
   * One sync run of a DAG whose one node calls a broker-minted LLM twice, over
   * host.ts's own sync wiring: createRunContextFactory builds the run's
   * context and spend meter over the shared infra (an in-memory spend ledger),
   * and createDagExecutor mints each node's declared LLM through the owner's
   * handle, metered by that context's meterMintedLlm. The run is the agent's
   * own on a brokering host, so the owner's sync bracket hands the body the
   * handle over the broker.
   */
  const meteredRun = async (calls: number) => {
    let providerCalls = 0;
    const provider: LlmClient = {
      sendStructured: async (req) => {
        providerCalls += 1;
        return ok({ output: req.schema.parse({}), rawText: "{}", ...tokensOnly(1, 0) });
      },
      sendWithTools: async (req) => {
        providerCalls += 1;
        return ok({ output: req.schema.parse({}), rawText: "{}", ...tokensOnly(1, 0) });
      },
    };
    const minted: ScopedCapabilityHandle = {
      [METERED_LLM]: { clientKind: "llm", client: provider, pricingModel: { kind: "request" }, runScopedOperations: {} },
    };
    const broker: CapabilityBroker = {
      provides: (capability) => capability === METERED_LLM,
      mintFor: async (_inv, requires) => ok(requires.includes(METERED_LLM) ? minted : {}),
    };
    const twice = createFetchNode({
      id: "call-broker",
      inputSchema: z.object({ query: z.string() }),
      outputSchema: z.object({ done: z.boolean() }),
      requires: [METERED_LLM] as const,
      fetch: async (_input, ctx) => {
        const request = { system: "s", user: "u", model: "gpt-4o", schema: z.object({}), nodeId: nodeId("call-broker") };
        const first = await ctx[METERED_LLM].sendStructured(request);
        if (!first.ok) return first;
        const second = await ctx[METERED_LLM].sendStructured(request);
        return second.ok ? ok({ done: true }) : second;
      },
    });
    const dag = defineDagFromArray({ id: "metered-dag", nodes: [twice], edges: [{ from: DAG_INPUT, to: "call-broker" }], outputNodeId: "call-broker" });
    const registered: RegisteredDag = {
      id: dagId("metered-dag"),
      team: canonicalTeam("eng"),
      route: "/dags/metered-dag/run",
      dag,
      inputSchema: z.object({ query: z.string() }),
      config: { timeout: 5_000, maxConcurrency: 2, cacheTtlMs: 60_000, checkpointTtlMs: 60_000, llmBudget: { calls } },
      meta: { description: "metered", version: "1.0.0" },
      loadedAt: Date.now(),
      sha: gitSha("c".repeat(40)),
      status: { kind: "healthy" },
      prompts: new Map(),
      modulePath: "/tmp/dags/eng/metered-dag/dag.ts",
    };
    const config = makeConfig();
    let concurrency = initConcurrency(50, 10);
    const deps: RunDagDeps = {
      admitRunAuthority: async (_identity, admittedDag, _header, id) =>
        ok(admittedOf(admittedDag, id, { kind: "agent", agentClientId: agentOf("fugue-agent-metered"), access: NO_APP_ACCESS })),
      runAuthority: lifecycleFake({
        brokering: { kind: "brokered", catalog: catalogOf({}), entra: DARK_ENTRA_LEG },
        capabilityAuthority: handlesThrough(broker),
      }),
      createContext: createRunContextFactory(fakeInfra(fakeRedis().redis), mkTenant("acme")),
      executeDag: createDagExecutor(config),
      getConcurrency: () => concurrency,
      setConcurrency: (next) => { concurrency = next; },
      circuit: { get: () => initCircuit(Date.now()), set: () => {} },
      circuitConfig: { threshold: 5, windowMs: 60_000 },
      clock: Date.now,
    };
    const res = await requestRun(runRouteApp(deps, readyHostState([registered])), "metered-dag", { query: "go" });
    return { status: res.status, body: await res.json(), providerCalls: () => providerCalls };
  };

  it("a call budget of one refuses the node's second minted call 429, the provider called once", async () => {
    const run = await meteredRun(1);
    expect(run.status).toBe(429);
    expect(run.providerCalls()).toBe(1);
  });

  it("a call budget of two lets both minted calls through: 200, the provider called twice", async () => {
    const run = await meteredRun(2);
    expect(run.status).toBe(200);
    expect(run.providerCalls()).toBe(2);
  });
});

describe("observability entry wiring", () => {
  const recording = () => {
    const lines: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
    const logger = {
      info: (message: string, data?: Record<string, unknown>) => lines.push({ level: "info", message, ...(data ? { data } : {}) }),
      warn: (message: string, data?: Record<string, unknown>) => lines.push({ level: "warn", message, ...(data ? { data } : {}) }),
      error: (message: string, data?: Record<string, unknown>) => lines.push({ level: "error", message, ...(data ? { data } : {}) }),
    };
    return { logger, lines };
  };

  it("routes framework diagnostics to the host log at their level, an error as its message", () => {
    const { logger, lines } = recording();
    const framework = frameworkLoggerOver(logger);

    framework.debug("dropped");
    framework.warn("export failed", new Error("socket closed"));
    framework.error("plain");

    expect(lines).toEqual([
      { level: "warn", message: "export failed", data: { detail: ["socket closed"] } },
      { level: "error", message: "plain" },
    ]);
  });

  it("names the host on every span, and a worker by its tenant", () => {
    expect<unknown>(observabilityResource()).toEqual({ serviceName: "fugue-host" });
    expect<unknown>(observabilityResource("lead" as never)).toEqual({
      serviceName: "fugue-host",
      attributes: { "service.namespace": "lead", "fugue.tenant": "lead" },
    });
  });

  it("the parsed config carries its plan: with no backend selected the host serves untraced", async () => {
    const { logger } = recording();
    const config = makeConfig();
    expect(config.observability.kind).toBe("off");

    let backends: readonly string[] | undefined;
    await withObservability(config, logger, observabilityResource(), async (observability) => {
      backends = observability.backends;
    });
    expect(backends).toEqual([]);
  });

  /** An MLflow plan over a fake pipeline whose shutdown is counted. */
  const tracedRun = () => {
    const drains: string[] = [];
    const plan: ObservabilityPlan = {
      kind: "exporting",
      targets: [{ kind: "mlflow", trackingUri: "http://localhost:5000" as never, experimentId: "0" as never }],
      sampleRatio: 1 as SampleRatio,
      content: "redacted",
      ignored: [],
    };
    const seams: Partial<ObservabilitySeams> = {
      initTracing: async (tracing) =>
        ({ policy: tracing.policy, flush: async () => {}, shutdown: async () => { drains.push("tracing"); }, exporterFailures: () => null }) as never,
      mlflowExporter: () => ({ export: (_s: unknown, cb: (r: { code: number }) => void) => cb({ code: 0 }), shutdown: async () => {} }) as never,
    };
    return { drains, config: { observability: plan }, seams };
  };

  it("drains observability once when serving throws, and rethrows the failure", async () => {
    const { logger } = recording();
    const { drains, config, seams } = tracedRun();
    const boom = new Error("boot failed");

    await expect(withObservability(config, logger, observabilityResource(), async () => { throw boom; }, seams)).rejects.toBe(boom);
    expect(drains).toEqual(["tracing"]);
  });

  it("a serve that already drained on its own exit path and then throws is not drained twice", async () => {
    const { logger } = recording();
    const { drains, config, seams } = tracedRun();

    await expect(
      withObservability(config, logger, observabilityResource(), async (observability) => {
        await observability.shutdown();
        throw new Error("after the shutdown hook");
      }, seams),
    ).rejects.toThrow("after the shutdown hook");
    expect(drains).toEqual(["tracing"]);
  });

  it("serving normally leaves observability running for the shutdown hook", async () => {
    const { logger } = recording();
    const { drains, config, seams } = tracedRun();

    await withObservability(config, logger, observabilityResource(), async () => {}, seams);
    expect(drains).toEqual([]);
  });
});
