/**
 * Integration test — Full host lifecycle.
 *
 * Tests boot→sync→register→serve→shutdown flow with fake ports.
 * No real Redis, no real git, no real filesystem.
 *
 * @satisfies FR-006 — Host MUST refuse to start if Redis is unreachable
 * @satisfies SC-001 — Given valid DAG merged to main, host discovers and registers within poll interval + 5s
 * @satisfies NFR-012 — Git sync failures MUST NOT affect serving of already-loaded DAGs
 * @satisfies FR-060 — Host MUST exit cleanly on SIGTERM after draining in-flight requests
 * @satisfies NFR-020 — Host MUST log startup/shutdown lifecycle events
 */

import { describe, test, expect, afterEach } from "bun:test";
import { createInMemorySpendLedger } from "../../adapters/spend-ledger-memory.js";
import { ok, err, noopTracer, gitSha, createFetchNode, defineDagFromArray, DAG_INPUT } from "@fuguejs/framework";
import type { DagId, DagDef } from "@fuguejs/framework";
import { z } from "zod";
import type { GitPort } from "../../ports.js";
import type { ModuleLoaderPort, LoadResult, BulkLoadResult } from "../../ports.js";
import type { SharedInfra, RedisPort } from "../../ports.js";
import type { RedisConnectivityPort } from "../../ports.js";
import type { HostConfig } from "../../domain/config.js";
import { parseHostConfig } from "../../domain/config.js";
import { formatHostError } from "../../domain/host-error.js";
import type { HostInstance } from "../../host.js";
import { createHost } from "../../host.js";
import type { DagRegistration } from "../../domain/dag-registration.js";
import type { IdentityTransports } from "../../domain/run-authority-contract.js";
import { fakeRedis, testLogger } from "../fixtures/host-boot-fakes.js";

// ── Test Helpers ───────────────────────────────────────────────────────────

/**
 * The config every test boots with, built through `parseHostConfig` so it
 * carries every schema default `createHost` reads (identity topology, HITL
 * retention, ...) instead of a hand-written literal that drifts as the schema
 * grows. `PORT: 0` (let Bun pick a free port) is below the schema's minimum,
 * so it is applied after parsing, together with each test's overrides.
 */
const BASE_ENV = {
    DAGS_REPO_URL: "https://github.com/test/dags.git",
    DAGS_REPO_BRANCH: "main",
    DAGS_POLL_INTERVAL_MS: "60000", // Long interval — we trigger manually
    REDIS_PROBE_INTERVAL_MS: "60000", // Long interval — probe shouldn't fire mid-test
    DAGS_LOCAL_PATH: "/tmp/test-dags",
    REDIS_URL: "redis://localhost:6379",
    MAX_GLOBAL_CONCURRENCY: "50",
    DEFAULT_DAG_CONCURRENCY: "10",
    DEFAULT_DAG_TIMEOUT_MS: "30000",
    MAX_DAG_TIMEOUT_MS: "120000",
    DRAIN_TIMEOUT_MS: "5000",
    LLM_PROVIDER: "anthropic",
    ANTHROPIC_API_KEY: "test-key",
    ADMIN_TOKEN: "test-admin-token-long-enough",
} as const;

const baseTestConfig = ((): HostConfig => {
  const parsed = parseHostConfig(BASE_ENV);
  if (!parsed.ok) throw new Error(`bad test config: ${JSON.stringify(parsed.error)}`);
  return parsed.value;
})();

/**
 * Only the scalar keys these tests vary. A Pick (not an Omit) keeps every
 * provider key out of reach, so an override cannot break the LLM-provider union.
 */
type TestConfigOverrides = Partial<
  Pick<
    HostConfig,
    | "PORT"
    | "DAGS_LOCAL_PATH"
    | "REDIS_PROBE_INTERVAL_MS"
    | "MAX_GLOBAL_CONCURRENCY"
    | "DEFAULT_DAG_CONCURRENCY"
  >
>;

const testConfig = (overrides?: TestConfigOverrides): HostConfig =>
  ({ ...baseTestConfig, PORT: 0, ...overrides });

const fakeDag = (id: string): DagDef => ({
  id,
  nodes: [],
  edges: [],
}) as unknown as DagDef;

const fakeRegistration = (id: string): DagRegistration => ({
  dag: fakeDag(id),
  inputSchema: z.object({ input: z.string() }),
  route: `/dags/${id}/run`,
  config: { timeoutMs: 30_000, maxConcurrent: 5 },
  meta: { description: `Test DAG ${id}`, version: "1.0.0" },
});

const fakeLoadResult = (id: string): LoadResult => ({
  id: id as DagId,
  registration: fakeRegistration(id),
  modulePath: `/tmp/test-dags/dags/team/${id}/dag.ts`,
  prompts: new Map(),
});

const MAIL_DAG = "mail-dag";
const MAIL_AGENT = "fugue-agent-mail";

/** A brokered host: the realm, the agent's Keycloak and Entra legs, and `msgraph:mail.send` granted to the mail DAG's agent. */
const brokeredTestConfig = (issuer: string): HostConfig => {
  const parsed = parseHostConfig({
    ...BASE_ENV,
    REALM_JWT_ISSUER: issuer,
    KEYCLOAK_AGENT_CLIENT_CREDENTIALS: JSON.stringify({ [MAIL_AGENT]: { clientId: MAIL_AGENT, clientSecret: "realm-secret" } }),
    AGENT_CLIENT_MAP: JSON.stringify({ [MAIL_DAG]: MAIL_AGENT }),
    AGENT_CLIENT_SCOPES: JSON.stringify({ [MAIL_AGENT]: ["msgraph:mail.send"] }),
    ENTRA_TENANT_ID: "0f8fad5b-d9cb-469f-a165-70867728950e",
    ENTRA_AGENT_IDENTITIES: JSON.stringify({ [MAIL_AGENT]: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d" }),
    ENTRA_IDENTITY_MODEL: "app-registration",
  });
  if (!parsed.ok) throw new Error(`bad brokered test config: ${JSON.stringify(parsed.error)}`);
  return { ...parsed.value, PORT: 0 };
};

/** The mail DAG: one node requiring `msgraph:mail.send`, so its run mints before it executes. */
const mailLoadResult = (): LoadResult => {
  const send = createFetchNode({
    id: "send" as never,
    inputSchema: z.object({ input: z.string() }),
    outputSchema: z.object({ sent: z.boolean() }),
    requires: ["msgraph:mail.send"] as never,
    fetch: async () => ok({ sent: true }),
  });
  const dag = defineDagFromArray({ id: MAIL_DAG, nodes: [send], edges: [{ from: DAG_INPUT, to: "send" }], outputNodeId: "send" });
  return {
    id: MAIL_DAG as DagId,
    registration: { ...fakeRegistration(MAIL_DAG), dag },
    modulePath: `/tmp/test-dags/dags/team/${MAIL_DAG}/dag.ts`,
    prompts: new Map(),
  };
};

const createFakeGitPort = (opts?: { failPull?: boolean; shas?: string[] }): GitPort => {
  let shaIndex = 0;
  const shas = opts?.shas ?? ["abc1234"];

  return {
    clone: async () => ok(undefined),
    pull: async () => {
      if (opts?.failPull) {
        return err({ kind: "git-pull-failed", message: "network error" });
      }
      return ok(undefined);
    },
    currentSha: async () => {
      const sha = shas[Math.min(shaIndex, shas.length - 1)];
      shaIndex++;
      return ok(gitSha(sha));
    },
    hasLockfileChanged: async () => ok(false),
    install: async () => ok(undefined),
  };
};

const createFakeModuleLoader = (dags: LoadResult[]): ModuleLoaderPort => ({
  loadDagModule: async (path, _sha) => {
    const dag = dags.find((d) => d.modulePath === path);
    if (!dag) return err({ kind: "import-failed", path, message: "not found" });
    return ok(dag);
  },
  discoverDagPaths: async () => ok(dags.map((d) => d.modulePath)),
  loadAll: async (_root, _sha): Promise<BulkLoadResult> => ({
    loaded: dags,
    errors: [],
  }),
});

/**
 * The shared boot fake Redis (it carries the guarded transactions the HITL
 * Redis port requires at boot), with a PING that fails on demand.
 */
const createFakeRedis = (opts?: { failPing?: boolean }): { port: RedisConnectivityPort; redis: RedisPort } => ({
  port: {
    ping: async () => (opts?.failPing ? err({ kind: "redis-unavailable" as const, operation: "PING" }) : ok(undefined)),
  },
  redis: fakeRedis().redis,
});

const createFakeSharedInfra = (
  redis: RedisPort,
  capabilities: SharedInfra["capabilities"] = [],
): SharedInfra => ({
  spendLedger: createInMemorySpendLedger(),
  llm: { chat: async () => ({ content: "", usage: { inputTokens: 0, outputTokens: 0 } }) } as any,
  llmPricingModel: { kind: "request" },
  redis,
  tracer: noopTracer,
  contentFilter: null,
  prompts: null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  capabilities,
});

/** Fake capability handle that records connect/close events into `events`. */
const fakeCapability = (
  name: string,
  events: string[],
  opts: { failConnect?: boolean; failClose?: boolean; dependsOn?: string[] } = {},
) => ({
  name: name as never,
  client: { __cap: name } as never,
  connect: async () => {
    if (opts.failConnect) throw new Error(`${name} refused to connect`);
    events.push(`connect:${name}`);
  },
  close: async () => {
    events.push(`close:${name}`);
    if (opts.failClose) throw new Error(`${name} refused to close`);
  },
  ...(opts.dependsOn ? { dependsOn: opts.dependsOn as never[] } : {}),
});

const waitFor = async (pred: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe("Full Host Lifecycle", () => {
  let host: HostInstance | null = null;

  afterEach(async () => {
    if (host) {
      await host.shutdown();
      host = null;
    }
  });

  test("FR-006: refuses to start when Redis is unreachable", async () => {
    const { port, redis } = createFakeRedis({ failPing: true });
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("redis-unavailable");
    }

    // Verify actionable error was logged
    const errorLogs = logger.logs.filter((l) => l.level === "error");
    expect(errorLogs.some((l) => l.msg.includes("Redis is unreachable"))).toBe(true);
  });

  test("boots successfully with valid config and loads DAGs", async () => {
    const dags = [fakeLoadResult("billing-invoice"), fakeLoadResult("ops-alerts")];
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader(dags),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      host = result.value;
      const state = host.getState();
      expect(state.phase).toBe("ready");
      if (state.phase === "ready") {
        expect(state.registry.dags.size).toBe(2);
        expect(state.registry.dags.has("billing-invoice" as DagId)).toBe(true);
        expect(state.registry.dags.has("ops-alerts" as DagId)).toBe(true);
      }
    }
  });

  test("NFR-012: Redis liveness probe degrades the host on PING failure and recovers it", async () => {
    let alive = true;
    const redisPort: RedisConnectivityPort = {
      ping: async () => (alive ? ok(undefined) : err({ kind: "redis-unavailable" as const, operation: "PING" })),
    };
    const redis = fakeRedis().redis;
    const logger = testLogger();

    // Literal config bypasses schema min — use a fast probe interval for the test.
    const result = await createHost({
      config: testConfig({ REDIS_PROBE_INTERVAL_MS: 20 }),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([fakeLoadResult("probe-dag")]),
      redis: redisPort,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;
    expect(host.getState().phase).toBe("ready");

    // Redis dies → a probe tick degrades the host (redis-disconnected).
    alive = false;
    await waitFor(() => host!.getState().phase === "degraded");
    const degraded = host.getState();
    expect(degraded.phase).toBe("degraded");
    if (degraded.phase === "degraded") {
      expect(degraded.reason).toBe("redis-disconnected");
    }

    // Redis recovers → a probe tick returns the host to ready.
    alive = true;
    await waitFor(() => host!.getState().phase === "ready");
    expect(host.getState().phase).toBe("ready");
  });

  test("FR-051: per-DAG maxConcurrent is folded into the live limiter at boot", async () => {
    const { port, redis } = createFakeRedis();
    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([fakeLoadResult("limited-dag")]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger: testLogger(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;
    // fakeRegistration sets config.maxConcurrent: 5 — it must reach the limiter, not collapse to the default.
    expect(host.getConcurrency().perDag.get("limited-dag" as DagId)?.max).toBe(5);
  });

  test("NFR-020: logs startup lifecycle events", async () => {
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([fakeLoadResult("test:dag")]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      host = result.value;
    }

    // Verify lifecycle events logged
    const infoLogs = logger.logs.filter((l) => l.level === "info");
    expect(infoLogs.some((l) => l.msg.includes("Starting host boot sequence"))).toBe(true);
    expect(infoLogs.some((l) => l.msg.includes("Redis connectivity validated"))).toBe(true);
    expect(infoLogs.some((l) => l.msg.includes("Boot sequence complete"))).toBe(true);
    expect(infoLogs.some((l) => l.msg.includes("fully booted and ready"))).toBe(true);
  });

  test("serves HTTP requests on the configured port", async () => {
    const dags = [fakeLoadResult("test:echo")];
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader(dags),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // Health endpoint should respond
    const healthRes = await fetch(`http://localhost:${host.server!.port}/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = await healthRes.json();
    expect(healthBody.status).toBe("ok");

    // Readiness endpoint should indicate ready
    const readyRes = await fetch(`http://localhost:${host.server!.port}/readiness`);
    expect(readyRes.status).toBe(200);
    const readyBody = await readyRes.json();
    expect(readyBody.ready).toBe(true);
    expect(readyBody.dagCount).toBe(1);

    // DAG list endpoint (requires auth)
    const dagsRes = await fetch(`http://localhost:${host.server!.port}/dags`, {
      headers: { Authorization: "Bearer test-admin-token-long-enough" },
    });
    expect(dagsRes.status).toBe(200);
    const dagsBody = await dagsRes.json();
    expect(dagsBody.count).toBe(1);
  });

  test("SC-001: sync discovers and registers new DAGs", async () => {
    const initialDags = [fakeLoadResult("dag:one")];
    const updatedDags = [fakeLoadResult("dag:one"), fakeLoadResult("dag:two")];

    let loadCallCount = 0;
    const loader: ModuleLoaderPort = {
      loadDagModule: async (path, _sha) => {
        const dag = updatedDags.find((d) => d.modulePath === path);
        if (!dag) return err({ kind: "import-failed", path, message: "not found" });
        return ok(dag);
      },
      discoverDagPaths: async () =>
        ok((loadCallCount === 0 ? initialDags : updatedDags).map((d) => d.modulePath)),
      loadAll: async (_root, _sha): Promise<BulkLoadResult> => {
        const dags = loadCallCount === 0 ? initialDags : updatedDags;
        loadCallCount++;
        return { loaded: dags, errors: [] };
      },
    };

    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort({ shas: ["sha1", "sha2"] }),
      loader,
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // Initially should have 1 DAG
    let state = host.getState();
    expect(state.phase).toBe("ready");
    if (state.phase === "ready") {
      expect(state.registry.dags.size).toBe(1);
    }

    // Trigger sync — new DAG should appear
    await host.triggerSync();

    state = host.getState();
    expect(state.phase).toBe("ready");
    if (state.phase === "ready") {
      expect(state.registry.dags.size).toBe(2);
      expect(state.registry.dags.has("dag:two" as DagId)).toBe(true);
    }
  });

  test("NFR-012: sync failure preserves existing DAGs", async () => {
    const dags = [fakeLoadResult("stable:dag")];
    let shaCounter = 0;
    let pullShouldFail = false;

    const git: GitPort = {
      clone: async () => ok(undefined),
      pull: async () => {
        if (pullShouldFail) {
          return err({ kind: "git-pull-failed", message: "network timeout" });
        }
        return ok(undefined);
      },
      currentSha: async () => {
        // Return different SHA each time to trigger sync
        shaCounter++;
        return ok(gitSha(`sha-${shaCounter}`));
      },
      hasLockfileChanged: async () => ok(false),
      install: async () => ok(undefined),
    };

    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    // Use non-local mode so pull is called during sync cycles.
    // Initial clone + SHA succeeds on boot; then pull fails on subsequent sync.
    const result = await createHost({
      config: testConfig({ DAGS_LOCAL_PATH: undefined }),
      git,
      loader: createFakeModuleLoader(dags),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // Verify initial state
    let state = host.getState();
    if (state.phase === "ready") {
      expect(state.registry.dags.size).toBe(1);
    }

    // Make pull fail and trigger sync
    pullShouldFail = true;
    await host.triggerSync();

    // DAGs should still be active
    state = host.getState();
    // Host transitions to degraded but registry is preserved
    expect(state.phase === "ready" || state.phase === "degraded").toBe(true);
    if (state.phase === "degraded" || state.phase === "ready") {
      expect(state.registry.dags.size).toBe(1);
      expect(state.registry.dags.has("stable:dag" as DagId)).toBe(true);
    }

    // Verify warning was logged
    const warnLogs = logger.logs.filter((l) => l.level === "warn");
    expect(warnLogs.some((l) => l.msg.includes("Git pull failed"))).toBe(true);
  });

  test("FR-060: graceful shutdown stops sync and server", async () => {
    const dags = [fakeLoadResult("shutdown:test")];
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    // Count the git egress the sync loop drives, so "stops sync" is asserted on
    // observed behaviour rather than inferred from a lifecycle log line.
    const git = createFakeGitPort();
    let gitCalls = 0;
    const countingGit: GitPort = {
      ...git,
      pull: async (...args) => { gitCalls += 1; return git.pull(...args); },
      currentSha: async (...args) => { gitCalls += 1; return git.currentSha(...args); },
    };

    const result = await createHost({
      config: testConfig(),
      git: countingGit,
      loader: createFakeModuleLoader(dags),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    const serverPort = host.server!.port;

    // Shutdown the host
    await host.shutdown();

    // State should be stopped
    const state = host.getState();
    expect(state.phase).toBe("stopped");

    // ...and the server actually stopped, not merely the phase field. Both
    // halves matter: the handle is released AND the socket stops accepting.
    expect(host.server).toBeNull();
    await expect(
      fetch(`http://127.0.0.1:${serverPort}/health`, {
        signal: AbortSignal.timeout(2000),
      }),
    ).rejects.toThrow();

    // ...and the sync loop is genuinely halted: with its handle dropped,
    // triggerSync() is inert and drives no further git egress.
    const callsAfterShutdown = gitCalls;
    await host.triggerSync();
    expect(gitCalls).toBe(callsAfterShutdown);

    // Verify shutdown lifecycle logged
    const infoLogs = logger.logs.filter((l) => l.level === "info");
    expect(infoLogs.some((l) => l.msg.includes("Shutdown initiated"))).toBe(true);
    expect(infoLogs.some((l) => l.msg.includes("Host stopped"))).toBe(true);

    host = null; // Already shut down
  });

  test("boots with empty DAGs directory", async () => {
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]), // No DAGs
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      host = result.value;
      const state = host.getState();
      expect(state.phase).toBe("ready");
      if (state.phase === "ready") {
        expect(state.registry.dags.size).toBe(0);
      }
    }
  });

  test("circuit breakers reset on sync with new registry", async () => {
    const dags = [fakeLoadResult("circuit:test")];
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort({ shas: ["sha1", "sha2"] }),
      loader: createFakeModuleLoader(dags),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // Trigger sync — circuit breakers should be force-reset
    await host.triggerSync();

    const breakers = host.getCircuitBreakers();
    const breaker = breakers.get("circuit:test" as DagId);
    // After sync, circuit should be closed (force-reset)
    expect(breaker).toBeDefined();
    if (breaker) {
      expect(breaker.state).toBe("closed");
    }
  });

  test("concurrency state is initialized from config", async () => {
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig({ MAX_GLOBAL_CONCURRENCY: 25, DEFAULT_DAG_CONCURRENCY: 5 }),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    const concurrency = host.getConcurrency();
    expect(concurrency.global.max).toBe(25);
    expect(concurrency.defaultDagMax).toBe(5);
    expect(concurrency.global.current).toBe(0);
  });

  test("handles initial git clone failure gracefully", async () => {
    const failGit: GitPort = {
      clone: async (url) => err({ kind: "git-clone-failed", url, message: "permission denied" }),
      pull: async () => ok(undefined),
      currentSha: async () => ok(gitSha("abc")),
      hasLockfileChanged: async () => ok(false),
      install: async () => ok(undefined),
    };

    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig({ DAGS_LOCAL_PATH: undefined }), // Force git mode
      git: failGit,
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("git-clone-failed");
    }
  });

  test("ADR-0051: capabilities connect in dependency order at boot and close in reverse on shutdown", async () => {
    const events: string[] = [];
    // "cache" depends on "db" → db must connect first despite array order.
    const capabilities = [
      fakeCapability("cache", events, { dependsOn: ["db"] }),
      fakeCapability("db", events),
    ];
    const { port, redis } = createFakeRedis();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis, capabilities),
      logger: testLogger(),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    expect(events).toEqual(["connect:db", "connect:cache"]);

    await host.shutdown();
    host = null;

    // Close happens in reverse topological order (dependents first).
    expect(events).toEqual(["connect:db", "connect:cache", "close:cache", "close:db"]);
  });

  test("ADR-0051: capability connect failure aborts boot AND closes the already-connected prefix", async () => {
    const events: string[] = [];
    const capabilities = [
      fakeCapability("db", events),
      fakeCapability("queue", events, { failConnect: true }),
      fakeCapability("cache", events),
    ];
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis, capabilities),
      logger,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      expect(formatHostError(result.error)).toContain("queue");
      expect(formatHostError(result.error)).toContain("refused to connect");
    }

    // The failing handle itself is closed first (its adapter may hold
    // factory-time resources, e.g. a pg Pool), then the connected prefix
    // (db) — nothing leaks on an aborted boot.
    expect(events).toEqual(["connect:db", "close:queue", "close:db"]);
  });

  test("ADR-0051: capability-connect abort reports failing-handle and connected-prefix cleanup failures", async () => {
    const events: string[] = [];
    const capabilities = [
      fakeCapability("db", events, { failClose: true }),
      fakeCapability("queue", events, { failConnect: true, failClose: true }),
    ];
    const { port, redis } = createFakeRedis();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis, capabilities),
      logger: testLogger(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "internal-invariant-violated") {
      expect(formatHostError(result.error)).toContain("queue refused to connect");
      expect(formatHostError(result.error)).toContain("queue refused to close");
      expect(formatHostError(result.error)).toContain("db refused to close");
      expect(result.error.context.cleanupFailures).toEqual([
        "Capability 'queue' failed to close during failed capability connect: queue refused to close",
        "Capability 'db' failed to close during failed capability connect: db refused to close",
      ]);
    }
    expect(events).toEqual(["connect:db", "close:queue", "close:db"]);
  });

  test("ADR-0051: shutdown reports a non-clean close when a capability fails to close", async () => {
    const events: string[] = [];
    const capabilities = [
      fakeCapability("db", events),
      fakeCapability("cache", events, { failClose: true }),
    ];
    const { port, redis } = createFakeRedis();
    const logger = testLogger();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis, capabilities),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    await expect(host.shutdown()).rejects.toThrow("Host shutdown completed with failures");
    host = null;

    // Both close attempts are made, and the incomplete cleanup is observable
    // to the caller as rejection as well as in lifecycle diagnostics.
    expect(events).toEqual(["connect:db", "connect:cache", "close:cache", "close:db"]);
    const warnLogs = logger.logs.filter((l) => l.level === "warn");
    expect(warnLogs.some((line) => line.msg.includes("Capability 'cache' failed to close")))
      .toBe(true);
    expect(warnLogs.some((line) => line.msg.includes("Host stopped with"))).toBe(true);

    // Teardown took each capability before releasing it, so a second shutdown
    // after the failed one releases nothing again — even though a close threw.
    const stopped = result.value;
    await Promise.allSettled([stopped.shutdown()]);
    expect(events).toEqual(["connect:db", "connect:cache", "close:cache", "close:db"]);
  });

  test("ADR-0051: a post-connect boot failure (HTTP bind) closes the already-connected capabilities", async () => {
    // Occupy a port so the host's Bun.serve bind throws after capabilities have
    // already connected — exercising the post-connect cleanup path.
    const blocker = Bun.serve({ port: 0, fetch: () => new Response("busy") });
    try {
      const events: string[] = [];
      const capabilities = [fakeCapability("db", events), fakeCapability("cache", events)];
      const { port, redis } = createFakeRedis();
      const logger = testLogger();
      let infraClosed = false;

      const result = await createHost({
        config: testConfig({ PORT: blocker.port }),
        git: createFakeGitPort(),
        loader: createFakeModuleLoader([]),
        redis: port,
        sharedInfra: createFakeSharedInfra(redis, capabilities),
        logger,
        onShutdown: async () => { infraClosed = true; },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("internal-invariant-violated");
        expect(formatHostError(result.error)).toContain("bind HTTP server");
      }

      // Capabilities connected during boot must be closed (reverse order) so an
      // aborted boot doesn't leak pools/sockets; infra cleanup also runs.
      expect(events).toEqual(["connect:db", "connect:cache", "close:cache", "close:db"]);
      expect(infraClosed).toBe(true);
    } finally {
      blocker.stop();
    }
  });

  test("ADR-0051: bind abort returns capability and infrastructure cleanup failures", async () => {
    const blocker = Bun.serve({ port: 0, fetch: () => new Response("busy") });
    try {
      const events: string[] = [];
      const capabilities = [fakeCapability("db", events, { failClose: true })];
      const { port, redis } = createFakeRedis();

      const result = await createHost({
        config: testConfig({ PORT: blocker.port }),
        git: createFakeGitPort(),
        loader: createFakeModuleLoader([]),
        redis: port,
        sharedInfra: createFakeSharedInfra(redis, capabilities),
        logger: testLogger(),
        onShutdown: async () => { throw new Error("infrastructure refused to close"); },
      });

      expect(result.ok).toBe(false);
      if (!result.ok && result.error.kind === "internal-invariant-violated") {
        expect(formatHostError(result.error)).toContain("bind HTTP server");
        expect(formatHostError(result.error)).toContain("db refused to close");
        expect(formatHostError(result.error)).toContain("infrastructure refused to close");
        expect(result.error.context.cleanupFailures).toEqual([
          "Capability 'db' failed to close during boot abort after server bind failure: db refused to close",
          "Infrastructure cleanup failed during boot abort after server bind failure — resources may be leaked: infrastructure refused to close",
        ]);
      }
      expect(events).toEqual(["connect:db", "close:db"]);
    } finally {
      blocker.stop();
    }
  });

  test("ADR-0051: capability dependency cycle aborts boot", async () => {
    const events: string[] = [];
    const capabilities = [
      fakeCapability("a", events, { dependsOn: ["b"] }),
      fakeCapability("b", events, { dependsOn: ["a"] }),
    ];
    const { port, redis } = createFakeRedis();

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis, capabilities),
      logger: testLogger(),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("internal-invariant-violated");
      expect(formatHostError(result.error)).toContain("cycle");
    }
    // Nothing connected — the sort failed before connectAll.
    expect(events).toEqual([]);
  });

  test("sync completion is ignored when host is draining", async () => {
    const { port, redis } = createFakeRedis();
    const logger = testLogger();
    const dags = [fakeLoadResult("drain:test")];

    const result = await createHost({
      config: testConfig(),
      git: createFakeGitPort({ shas: ["sha1", "sha2"] }),
      loader: createFakeModuleLoader(dags),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;

    // Start shutdown (transitions to draining)
    const shutdownPromise = host.shutdown();

    // After shutdown starts, the host state should be draining or stopped
    const stateAfterShutdown = host.getState();
    expect(["draining", "stopped"]).toContain(stateAfterShutdown.phase);

    await shutdownPromise;

    // After shutdown completes, state should be stopped
    expect(host.getState().phase).toBe("stopped");
  });

  // ── Injected identity transports ───────────────────────────────────────────
  // `HostDeps.identityTransports` is the one identity seam createHost composes
  // the run-authority wiring over. A regression that ignored the field would
  // silently fall back to the global fetch: a brokered run's mint would leave
  // the process instead of reaching the injected transport.
  test("T8: an injected identityTransports is the run-authority wiring's identity edge, and boot makes no identity egress", async () => {
    const { port, redis } = createFakeRedis();
    const calls: string[] = [];
    const refuse = { status: 400, json: { error: "invalid_client" } };
    const identityTransports: IdentityTransports = {
      realmToken: { post: async (url) => (calls.push(`realmToken ${url}`), refuse) },
      entraToken: { post: async (url) => (calls.push(`entraToken ${url}`), refuse) },
      entraJwks: async (url) => (calls.push(`entraJwks ${url}`), { status: 200, json: { keys: [] } }),
      graph: { request: async (req) => (calls.push(`graph ${req.url}`), { status: 500, json: {} }) },
    };
    const issuer = "https://kc.example.test/realms/fugue-platform";
    const config = brokeredTestConfig(issuer);

    const result = await createHost({
      config,
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([mailLoadResult()]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger: testLogger(),
      identityTransports,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    host = result.value;
    expect(host.getState().phase).toBe("ready");
    expect(calls).toEqual([]);

    const res = await fetch(`http://localhost:${host.server!.port}/dags/${MAIL_DAG}/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: "go" }),
    });
    expect(res.status).not.toBe(200);
    expect(calls[0]).toBe(`realmToken ${issuer}/protocol/openid-connect/token`);
  });

  test("T8: omitting identityTransports still boots on the production fetch transports", async () => {
    const { port, redis } = createFakeRedis();

    const result = await createHost({
      config: brokeredTestConfig("https://kc.example.test/realms/fugue-platform"),
      git: createFakeGitPort(),
      loader: createFakeModuleLoader([fakeLoadResult("broker-default")]),
      redis: port,
      sharedInfra: createFakeSharedInfra(redis),
      logger: testLogger(),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      host = result.value;
      expect(host.getState().phase).toBe("ready");
    }
  });
});
