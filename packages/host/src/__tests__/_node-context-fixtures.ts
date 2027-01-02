/**
 * Shared fixtures and module augmentations for the split node-context-factory
 * test suites.
 */

import { createInMemorySpendLedger } from "../adapters/spend-ledger-memory.js";
import {
  ok,
  err,
  dagId,
  runId as makeRunId,
  nodeId as makeNodeId,
  gitSha,
  noopTracer,
  noopObserver,
  tokensOnly,
} from "@fuguejs/framework";
import type {
  Result,
  RunId,
  NodeId,
  LlmClient,
  LlmRequest,
  LlmResponse,
  SendWithToolsRequest,
  NodeContext,
  FrameworkError,
  Checkpointer,
  TypedNodeContext,
} from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { RedisPort, SharedInfra } from "../ports.js";
import type { RegisteredDag } from "../domain/registry.js";
import { z } from "zod";
import { createNodeContextForDag } from "../adapters/node-context-factory.js";
import { mkTenant } from "./fixtures/host-boot-fakes.js";
import { markTeam } from "../domain/auth.js";

export interface AugmentedLlmClient extends LlmClient {
  readonly sendAlias: LlmClient["sendStructured"];
}

declare module "@fuguejs/framework" {
  interface CapabilityRegistry {
    criticLlm: LlmClient;
    augmentedLlm: AugmentedLlmClient;
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

export const testDagId = dagId("test-dag");
/** The TTL of a cache or checkpoint writer whose test is not about expiry. */
export const TTL_SEC = 60;
export const testRunId = makeRunId("run-001");
export const testNodeId = makeNodeId("node-a");
// Every key builder + namespaced adapter is now tenant-scoped. The unit tests
// here use a single fixed tenant; setup and assertion both go through the same
// constant, so the prefix is consistent regardless of its literal value.
export const testTenant = mkTenant("eng");

export const memoryLedgerMetadata = Object.freeze({
  role: "redis-fallback" as const,
  backend: "memory" as const,
  durability: "process" as const,
});

export const makeDag = (overrides?: Partial<RegisteredDag["config"]>): RegisteredDag => ({
  id: testDagId,
  team: markTeam("eng"),
  route: "/dags/test-dag/run",
  // Fixture-only DAG shape: context building never inspects nodes or edges.
  dag: { id: "test-dag", nodes: [], edges: [] } as unknown as RegisteredDag["dag"],
  inputSchema: z.any(),
  config: {
    timeout: 30_000,
    maxConcurrency: 10,
    cacheTtlMs: 60_000,
    checkpointTtlMs: 60_000,
    ...overrides,
  },
  meta: { description: "test", version: "1.0.0" },
  loadedAt: 1000,
  sha: gitSha("abc123"),
  status: { kind: "healthy" },
  prompts: new Map(),
  modulePath: "/tmp/dags/eng/test-dag/dag.ts",
});

export const createMockRedis = (store: Map<string, string> = new Map()): {
  redis: RedisPort;
  calls: { op: string; key: string }[];
} => {
  const calls: { op: string; key: string }[] = [];
  // Hashes live apart from strings because Redis's do: a GET of a hash key is a
  // type error there, so a fake that blurred them would hide an adapter
  // reaching for the wrong one. Present at all because the node context now
  // wires a `checkpointer` capability over these two primitives (F1 PR-B).
  const hashes = new Map<string, Map<string, string>>();
  const redis: RedisPort = {
    get: async (key) => {
      calls.push({ op: "get", key });
      const val = store.get(key);
      return ok(val ?? null);
    },
    set: async (key, value) => {
      calls.push({ op: "set", key });
      store.set(key, value);
      return ok(null);
    },
    del: async (key) => {
      calls.push({ op: "del", key });
      store.delete(key);
      return ok(1);
    },
    scan: async (pattern, _cursor = "0") => {
      const prefix = pattern.replace(/\*$/, "");
      return ok({ cursor: "0", keys: [...store.keys()].filter(k => k.startsWith(prefix)) });
    },
    setNx: async (key, value) => {
      if (store.has(key)) return ok(false);
      store.set(key, value);
      return ok(true);
    },
    compareAndDelete: async (key, expected) => ok(store.get(key) === expected && store.delete(key)),
    sAdd: async () => ok(1),
    sRem: async () => ok(1),
    sMembers: async () => ok([]),
    hGetAll: async (key) => {
      calls.push({ op: "hGetAll", key });
      return ok(Object.fromEntries(hashes.get(key) ?? new Map<string, string>()));
    },
    hSet: async (key, field, value) => {
      calls.push({ op: "hSet", key });
      const hash = hashes.get(key) ?? new Map<string, string>();
      hash.set(field, value);
      hashes.set(key, hash);
      return ok(undefined);
    },
  };
  return { redis, calls };
};

export const failingRedis = (): RedisPort => ({
  get: async () => err({ kind: "redis-unavailable", operation: "get" } as HostError),
  set: async () => err({ kind: "redis-unavailable", operation: "set" } as HostError),
  del: async () => err({ kind: "redis-unavailable", operation: "del" } as HostError),
  compareAndDelete: async () => err({ kind: "redis-unavailable", operation: "compare-and-delete" } as HostError),
  scan: async () => err({ kind: "redis-unavailable", operation: "scan" } as HostError),
  setNx: async () => err({ kind: "redis-unavailable", operation: "setnx" } as HostError),
  sAdd: async () => err({ kind: "redis-unavailable", operation: "sadd" } as HostError),
  sRem: async () => err({ kind: "redis-unavailable", operation: "srem" } as HostError),
  sMembers: async () => err({ kind: "redis-unavailable", operation: "smembers" } as HostError),
});

// ── resolveTtl ─────────────────────────────────────────────────────────────

/**
 * THE one shared-infra fixture. It was redefined verbatim in six places (plus
 * two parameterized-but-identical copies) — every copy carrying the same stub
 * llm/redis/tracer/logger — so a change to what `SharedInfra` requires had to be
 * remembered eight times. `capabilities` defaults to none; the tests that care
 * pass the handles they are actually asserting on.
 */
export const baseSharedInfra = (
  capabilities: SharedInfra["capabilities"] = [],
): SharedInfra => ({
  // Stub base LLM: these tests replace it with their own client before calling it.
  llm: { chat: async () => ({ content: "", usage: { inputTokens: 0, outputTokens: 0 } }) } as unknown as SharedInfra["llm"],
  llmPricingModel: { kind: "request" },
  redis: createMockRedis().redis,
  spendLedger: createInMemorySpendLedger(),
  tracer: noopTracer,
  observer: noopObserver,
  contentFilter: null,
  prompts: null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  capabilities,
});

export type TestContextOptions = {
  readonly shared?: SharedInfra;
  readonly dag?: RegisteredDag;
  readonly run?: RunId;
  readonly signal?: AbortSignal;
};

/** The `checkpointer` a node that requires it reads off the context, absent when it is not wired. */
export const checkpointerOf = (ctx: NodeContext): Checkpointer | null | undefined =>
  (ctx as TypedNodeContext<["checkpointer"]>).checkpointer;

/** Defaults the run identity and wiring; focused cases vary only their seam. */
export const createTestContext = (opts: TestContextOptions = {}) =>
  createNodeContextForDag(
    opts.shared ?? baseSharedInfra(),
    opts.dag ?? makeDag(),
    opts.run ?? testRunId,
    opts.signal ?? new AbortController().signal,
  );

/**
 * ONE client fake and ONE request shape for the file.
 *
 * These were defined three times in three describe blocks — the third copy
 * added while closing a round-2 finding, in a file whose own fixture comment
 * already flagged the duplication once. Nothing about them is block-specific.
 */
export const fakeLlm = (tokensIn: number, tokensOut: number) => {
  const calls: NodeId[] = [];
  const llm: LlmClient = {
    sendStructured: async <O>(req: LlmRequest<O>): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      calls.push(req.nodeId);
      return ok({ output: {} as O, ...tokensOnly(tokensIn, tokensOut), rawText: "" });
    },
    sendWithTools: async <O>(req: SendWithToolsRequest<O>, _ctx: NodeContext): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      calls.push(req.nodeId);
      return ok({ output: {} as O, ...tokensOnly(tokensIn, tokensOut), rawText: "" });
    },
  };
  return { llm, calls };
};

export const structuredReq = (): LlmRequest<unknown> => ({
  system: "s",
  user: "u",
  model: "m",
  schema: z.unknown(),
  nodeId: testNodeId,
});

/** Same request on a PRICED model, so a usd ceiling compares a real cost. */
export const pricedReq = (): LlmRequest<unknown> => ({ ...structuredReq(), model: "gpt-4o" });
