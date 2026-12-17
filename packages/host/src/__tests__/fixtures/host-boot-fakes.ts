/**
 * Shared `createHost` boot fakes — the lightweight fake-port stack the host
 * boot tests use (host-uds-bind.test.ts, entrypoint-wiring.test.ts,
 * runtime-capabilities.test.ts, node-context-factory.test.ts,
 * spend-ledger.test.ts, hitl-reconciliation-lifecycle.test.ts, and the
 * integration suites). Kept as a list rather than "several tests" because a
 * stale name here is how a fixture drifts from its callers — `grep -rl
 * host-boot-fakes` is the source of truth.
 *
 * No real Redis/git/filesystem-of-DAGs: every port is a plain in-memory fake
 * (the repo's established port/fake idiom — no mock frameworks). The socket
 * fetch helper covers Bun's UDS `fetch` option.
 */

import { ok, err, noopTracer, noopObserver, gitSha } from "@fuguejs/framework";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort, ModuleLoaderPort, BulkLoadResult, SharedInfra, RedisPort } from "../../ports.js";
import type { RedisConnectivityPort } from "../../lifecycle/startup.js";
import type { SyncLogger } from "../../sync/sync-loop.js";
import type { HostConfig } from "../../domain/config.js";
import { parseHostConfig } from "../../domain/config.js";
import { tenantId } from "../../domain/tenant.js";
import { createInMemorySpendLedger } from "../../adapters/spend-ledger-memory.js";

/**
 * The one test host env: the keys the schema requires, plus poll and probe
 * intervals long enough that neither fires mid-test. Every other key is the
 * schema's default, so a key the schema adds reaches every test config here.
 */
const TEST_HOST_ENV = {
  DAGS_REPO_URL: "https://github.com/test/dags.git",
  DAGS_LOCAL_PATH: "/tmp/test-dags",
  REDIS_URL: "redis://localhost:6379",
  // PORT is unused in UDS mode (we bind a socket), but parse requires >=1.
  PORT: "8080",
  DAGS_POLL_INTERVAL_MS: "60000",
  REDIS_PROBE_INTERVAL_MS: "60000",
  LLM_PROVIDER: "anthropic",
  ANTHROPIC_API_KEY: "test-key",
  ADMIN_TOKEN: "test-admin-token-long-enough",
} as const;

/** The test host env with `overrides`, exactly as startup parses it: for a test that asserts a refusal. */
export const parseTestHostConfig = (overrides?: Record<string, string | undefined>): ReturnType<typeof parseHostConfig> =>
  parseHostConfig({ ...TEST_HOST_ENV, ...overrides });

export const makeConfig = (overrides?: Record<string, string | undefined>): HostConfig => {
  const r = parseTestHostConfig(overrides);
  if (!r.ok) throw new Error(`bad test config: ${JSON.stringify(r.error)}`);
  return r.value;
};

/**
 * A test host config served over TCP on an ephemeral port: `PORT: 0` lets Bun
 * pick a free one. 0 is below the schema's minimum, so it is applied after
 * parsing.
 */
export const makeConfigOnEphemeralPort = (overrides?: Record<string, string | undefined>): HostConfig => ({
  ...makeConfig(overrides),
  PORT: 0,
});

export const fakeGit = (): GitPort => ({
  clone: async () => ok(undefined),
  pull: async () => ok(undefined),
  currentSha: async () => ok(gitSha("abc1234")),
  hasLockfileChanged: async () => ok(false),
  install: async () => ok(undefined),
});

export const fakeLoader = (): ModuleLoaderPort => ({
  loadDagModule: async (path) => err({ kind: "import-failed", path, message: "not found" }),
  discoverDagPaths: async () => ok([]),
  loadAll: async (): Promise<BulkLoadResult> => ({ loaded: [], errors: [] }),
});

export const fakeRedis = (): { port: RedisConnectivityPort; redis: RedisPort } => {
  const store = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  return {
    port: { ping: async () => ok(undefined) },
    redis: {
      get: async (key) => ok(store.get(key) ?? null),
      set: async (key, value) => { store.set(key, value); return ok("OK" as string | null); },
      del: async (key) => { const had = store.has(key) ? 1 : 0; store.delete(key); return ok(had); },
      scan: async (pattern) => {
        const prefix = pattern.replace(/\*$/, "");
        return ok({ cursor: "0", keys: [...store.keys()].filter((k) => k.startsWith(prefix)) });
      },
      setNx: async (key, value) => { if (store.has(key)) return ok(false); store.set(key, value); return ok(true); },
      compareAndDelete: async (key, expected) => { if (store.get(key) !== expected) return ok(false); store.delete(key); return ok(true); },
      compareAndExpire: async (key, expected) => ok(store.get(key) === expected),
      setIfValue: async (guard, expected, key, value) => {
        if (store.get(guard) !== expected) return ok(false);
        store.set(key, value);
        return ok(true);
      },
      setAllIfValues: async (guards, writes) => {
        if (guards.some((guard) => store.get(guard.key) !== guard.expectedValue)) return ok(false);
        for (const write of writes) store.set(write.key, write.value);
        return ok(true);
      },
      setNxIfPresent: async (guard, key, value) => {
        if (!store.has(guard)) return ok("not-present" as const);
        if (store.has(key)) return ok("exists" as const);
        store.set(key, value);
        return ok("created" as const);
      },
      sAdd: async (key, member) => {
        const s = sets.get(key) ?? new Set<string>(); const had = s.has(member); s.add(member); sets.set(key, s); return ok(had ? 0 : 1);
      },
      sRem: async (key, member) => {
        const s = sets.get(key); if (!s || !s.has(member)) return ok(0); s.delete(member); return ok(1);
      },
      sMembers: async (key) => ok(Array.from(sets.get(key) ?? [])),
    },
  };
};

export const fakeInfra = (redis: RedisPort): SharedInfra => ({
  llm: { chat: async () => ({ content: "", usage: { inputTokens: 0, outputTokens: 0 } }) } as never,
  llmPricingModel: { kind: "request" },
  redis,
  spendLedger: createInMemorySpendLedger(),
  tracer: noopTracer,
  observer: noopObserver,
  contentFilter: null,
  prompts: null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  capabilities: [],
});

/**
 * Recording logger for boot/lifecycle tests. Captures `data` as well as the
 * message: a diagnostic's structured payload is often the assertion (the
 * fallback breadcrumb, the error detail), and a fixture that dropped it forced
 * callers to hand-roll their own.
 */
export const testLogger = (): SyncLogger & {
  logs: Array<{ level: string; msg: string; data?: unknown }>;
} => {
  const logs: Array<{ level: string; msg: string; data?: unknown }> = [];
  return {
    logs,
    info: (msg, data) => logs.push({ level: "info", msg, data }),
    warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    error: (msg, data) => logs.push({ level: "error", msg, data }),
  };
};

export const mkTenant = (id: string) => {
  const r = tenantId(id);
  if (!r.ok) throw new Error(`bad tenant ${id}`);
  return r.value;
};

/** fetch over a Unix-domain socket (Bun) at an absolute path. */
export const fetchOverUds = (sock: string, path: string, headers?: Record<string, string>): Promise<Response> =>
  fetch(`http://uds.fugue.internal${path}`, {
    headers,
    unix: sock,
  } as RequestInit & { unix: string });
