/**
 * Tests for the metered-llm decorator (adapters/metered-llm.ts).
 *
 * Covers: attribution stamp present on every call, no-budget passthrough,
 * spend aggregation across calls, pre-call refusal once a ceiling is reached,
 * the sequential crossing-call allowance (FR-104), learned concurrent
 * reservation accounting (SC-003, with no one-call claim for cold/larger
 * bursts), cost ceilings, structured logs, and zero provider egress on refusal.
 */

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  ok,
  err,
  FakeLlmClient,
  makeNodeContext,
  dagId as makeDagId,
  runId as makeRunId,
  nodeId as makeNodeId,
  tokensOnly,
  ceilings,
  observedOf,
  NO_SPEND,
  pricedCall,
  resourceName,
  tool,
  usdToMicros,
  llmModelId,
} from "@fuguejs/framework";
import type {
  LlmClient,
  LlmRequest,
  LlmResponse,
  SendWithToolsRequest,
  NodeContext,
  Result,
  FrameworkError,
  NodeId,
  Ceiling,
  Ceilings,
  SingleShotCachePolicy,
} from "@fuguejs/framework";
import type { LogPort, SpendLedgerPort } from "../ports.js";
import { createMeteredLlm as createMeteredLlmClient } from "../adapters/metered-llm.js";
import {
  createRunSpendAuthority,
  type RunSpendAuthorityDeps,
} from "../adapters/run-spend-authority.js";
import { createInMemorySpendLedger } from "../adapters/spend-ledger-memory.js";
import { collectLogs } from "../adapters/__tests__/fixtures/log-capture.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const dagId = makeDagId("test-dag");
const runId = makeRunId("run-001");
const nodeA = makeNodeId("node-a");

/**
 * A token-only budget, in the shape the decorator now takes.
 *
 * Every case below predates cost-denominated ceilings and asserts token
 * arithmetic, so they all declare a `tokens` ceiling — the axis whose behaviour
 * they were written to pin. The dollar and call axes get their own coverage
 * against the pure meter (`llm-meter.test.ts`).
 */
const tokenBudget = (limit: number): Ceilings => {
  const c = ceilings([{ kind: "tokens", limit } as Ceiling]);
  if (c === undefined) throw new Error("expected non-empty ceilings");
  return c;
};

/** The cumulative token figure from an `llm.metered` log line. */
const cumulativeTokens = (data?: Record<string, unknown>): number | undefined =>
  (data?.["cumulative"] as { tokens?: number } | undefined)?.tokens;

const cumulativeCalls = (data?: Record<string, unknown>): number | undefined =>
  (data?.["cumulative"] as { calls?: number } | undefined)?.calls;

/**
 * Fake inner LlmClient: records every request it receives and returns a
 * configurable per-call token count. `calls` lets a test assert the decorator
 * delegated (and how many times — zero on refusal proves no network round trip).
 */
const fakeInner = (tokensIn: number, tokensOut: number) => {
  const calls: { op: string; nodeId: NodeId }[] = [];
  const respond = <O>(_req: { nodeId: NodeId }, output: O): Result<LlmResponse<O>, FrameworkError> =>
    ok({ output, ...tokensOnly(tokensIn, tokensOut), rawText: "" });
  const inner: LlmClient = {
    sendStructured: async <O>(req: LlmRequest<O>) => {
      calls.push({ op: "sendStructured", nodeId: req.nodeId });
      return respond(req, {} as O);
    },
    sendWithTools: async <O>(req: SendWithToolsRequest<O>, _ctx: NodeContext) => {
      calls.push({ op: "sendWithTools", nodeId: req.nodeId });
      return respond(req, {} as O);
    },
  };
  return { inner, calls };
};

const failingWithoutUsage = (): LlmClient => ({
  sendStructured: async (req) =>
    err({ kind: "transient", nodeId: req.nodeId, message: "boom" }),
  sendWithTools: async (req) =>
    err({ kind: "transient", nodeId: req.nodeId, message: "boom" }),
});

const structuredReq = (nodeId: NodeId): LlmRequest<unknown> => ({
  system: "s",
  user: "u",
  model: "m",
  schema: z.unknown(),
  nodeId,
});

const toolsReq = (nodeId: NodeId): SendWithToolsRequest<unknown> => ({
  system: "s",
  user: "u",
  model: "m",
  tools: [],
  schema: z.unknown(),
  nodeId,
});

const fakeCtx = {} as NodeContext;
const REQUEST_PRICING = { kind: "request" } as const;

const memoryLedgerMetadata = Object.freeze({
  role: "redis-fallback" as const,
  backend: "memory" as const,
  durability: "process" as const,
});

type TestAuthorityOptions = {
  readonly logger: LogPort;
  readonly limits?: Ceilings;
};

/** Fresh authority state for every case; callers vary only policy and diagnostics. */
const createTestAuthority = ({ logger, limits }: TestAuthorityOptions) =>
  createRunSpendAuthority({
    dagId,
    runId,
    ledger: createInMemorySpendLedger(),
    hydrated: { kind: "known", spend: NO_SPEND },
    ...(limits !== undefined ? { limits } : {}),
    logger,
  });

/** Tests the public decorator through the real shared authority. */
const createMeteredLlm = (
  inner: LlmClient,
  opts: TestAuthorityOptions,
): LlmClient =>
  createMeteredLlmClient(inner, "llm", createTestAuthority(opts), REQUEST_PRICING);

const createMeteredLlmWithDeps = (
  inner: LlmClient,
  deps: RunSpendAuthorityDeps,
): LlmClient =>
  createMeteredLlmClient(inner, "llm", createRunSpendAuthority(deps), REQUEST_PRICING);

// ── Tests ──────────────────────────────────────────────────────────────────

describe("metered-llm: no budget (FR-106 passthrough)", () => {
  it("delegates and never refuses when budget is undefined", async () => {
    const { inner, calls } = fakeInner(1_000_000, 0);
    const { logger } = collectLogs();
    const metered = createMeteredLlm(inner, { logger });

    for (let i = 0; i < 5; i++) {
      const res = await metered.sendStructured(structuredReq(nodeA));
      expect(res.ok).toBe(true);
    }
    expect(calls.length).toBe(5); // all delegated, none refused
  });
});

// `createMeteredLlm` THROWS on a malformed pricing model rather than returning
// a Result: it is a boot/mint-time authoring fault, not a per-call outcome. The
// host's `meterMintedLlm` converts that throw into a typed `validation` error so
// a broker-delivered LLM capability fails closed instead of crashing the node —
// see `node-context-factory-llm.test.ts`. Pin the throw itself here so the two
// halves of that contract cannot drift apart.
describe("metered-llm: a malformed pricing model is rejected at construction", () => {
  const malformed: ReadonlyArray<readonly [string, unknown]> = [
    ["unknown kind", { kind: "per-token" }],
    ["fixed without a model", { kind: "fixed" }],
    ["fixed with an empty model", { kind: "fixed", model: "" }],
    ["request with an extra own key", { kind: "request", model: PRICED_MODEL }],
    ["unpriced with an extra own key", { kind: "unpriced", model: PRICED_MODEL }],
    ["fixed with an extra own key", { kind: "fixed", model: PRICED_MODEL, extra: 1 }],
    ["a non-object", "request"],
    ["null", null],
  ];

  for (const [label, pricingModel] of malformed) {
    it(`throws a TypeError for ${label}`, () => {
      const { inner } = fakeInner(1, 0);
      const { logger } = collectLogs();
      expect(() =>
        createMeteredLlmClient(
          inner,
          "llm",
          createTestAuthority({ logger }),
          pricingModel as never,
        )).toThrow(TypeError);
    });
  }

  it("rejects an accessor-backed pricing model without invoking the getter", () => {
    const { inner } = fakeInner(1, 0);
    const { logger } = collectLogs();
    let reads = 0;
    const hostile = Object.defineProperty({}, "kind", {
      enumerable: true,
      get: () => { reads += 1; return "request"; },
    });

    expect(() =>
      createMeteredLlmClient(
        inner,
        "llm",
        createTestAuthority({ logger }),
        hostile as never,
      )).toThrow(/must be an own data property/);
    expect(reads).toBe(0);
  });
});

describe("metered-llm: narrow standard surface", () => {
  it("exposes only authority-bearing provider operations for an augmented inner client", async () => {
    const augmented = {
      label: "boot-only",
      alias: () => "must not cross the run seam",
      ...fakeInner(2, 1).inner,
    };
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlmClient(
      augmented,
      "llm",
      createTestAuthority({ logger }),
      REQUEST_PRICING,
    );

    expect(Object.keys(metered).sort()).toEqual(["sendStructured", "sendWithTools"]);
    expect("alias" in metered).toBe(false);
    expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true);
    expect((await metered.sendWithTools(toolsReq(nodeA), fakeCtx)).ok).toBe(true);
    expect(logs.filter((line) => line.msg === "llm.metered")).toHaveLength(2);
  });
});

describe("metered-llm: request boundary snapshots", () => {
  it("rejects stateful request accessors before admission or provider egress", async () => {
    const { inner, calls } = fakeInner(1, 0);
    const metered = createMeteredLlm(inner, { logger: collectLogs().logger });
    let reads = 0;
    const hostileStructured = { ...structuredReq(nodeA) };
    Object.defineProperty(hostileStructured, "model", {
      enumerable: true,
      get: () => (++reads % 2 === 1 ? "gpt-4o" : "gpt-4o-mini"),
    });
    const hostileTools = { ...toolsReq(nodeA) };
    Object.defineProperty(hostileTools, "cache", {
      enumerable: true,
      get: () => ({ kind: "conversation", ttl: "1h" }),
    });

    const structured = await metered.sendStructured(hostileStructured);
    const tools = await metered.sendWithTools(hostileTools, fakeCtx);

    expect(structured.ok).toBe(false);
    expect(tools.ok).toBe(false);
    if (!structured.ok) expect(structured.error.kind).toBe("validation");
    if (!tools.ok) expect(tools.error.kind).toBe("validation");
    expect(reads).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [
      "sendStructured",
      (client: LlmClient, model: unknown) => client.sendStructured({
        ...structuredReq(nodeA),
        model,
      } as LlmRequest<unknown>),
    ],
    [
      "sendWithTools",
      (client: LlmClient, model: unknown) => client.sendWithTools({
        ...toolsReq(nodeA),
        model,
      } as SendWithToolsRequest<unknown>, fakeCtx),
    ],
  ] as const)("rejects malformed models before %s provider egress", async (_operation, invoke) => {
    const { inner, calls } = fakeInner(1, 0);
    const metered = createMeteredLlm(inner, { logger: collectLogs().logger });
    let coercions = 0;
    const statefulModel = {
      [Symbol.toPrimitive]: () => {
        coercions += 1;
        if (coercions > 1) throw new Error("second model coercion escaped settlement");
        return "gpt-4o";
      },
    };

    for (const model of [Symbol("model"), statefulModel]) {
      const result = await invoke(metered, model);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("validation");
    }
    expect(coercions).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("rejects revoked and accessor-backed tool arrays without invoking them", async () => {
    const { inner, calls } = fakeInner(1, 0);
    const metered = createMeteredLlm(inner, { logger: collectLogs().logger });
    const revoked = Proxy.revocable([], {});
    revoked.revoke();
    let reads = 0;
    const accessorTools: unknown[] = [];
    Object.defineProperty(accessorTools, "0", {
      enumerable: true,
      get: () => {
        reads += 1;
        return {};
      },
    });

    for (const tools of [revoked.proxy, accessorTools]) {
      const result = await metered.sendWithTools({
        ...toolsReq(nodeA),
        tools,
      } as SendWithToolsRequest<unknown>, fakeCtx);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("validation");
    }
    expect(reads).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("passes a valid non-empty frozen tool snapshot to the provider and settles", async () => {
    let received: SendWithToolsRequest<unknown> | undefined;
    const inner: LlmClient = {
      sendStructured: async () => ok({ output: null as never, rawText: "", ...tokensOnly(1, 0) }),
      sendWithTools: async (request) => {
        received = request;
        return ok({ output: null as never, rawText: "", ...tokensOnly(1, 0) });
      },
    };
    const metered = createMeteredLlm(inner, { logger: collectLogs().logger });
    const echo = tool({
      name: "echo",
      description: "Echo input",
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.object({ text: z.string() }),
      sideEffects: { kind: "none" },
      run: async ({ text }) => ({ text }),
    });
    const source = { ...toolsReq(nodeA), tools: [echo] };

    expect((await metered.sendWithTools(source, fakeCtx)).ok).toBe(true);
    expect(received).not.toBe(source);
    expect(Object.isFrozen(received)).toBe(true);
    expect(Object.isFrozen(received?.tools)).toBe(true);
    expect(Object.isFrozen(received?.tools[0])).toBe(true);
    expect(received?.tools[0]).not.toBe(echo);
    expect(received?.tools[0]?.name).toBe(echo.name);
    expect(received?.tools[0]?.run).toBe(echo.run);
    expect(received?.tools[0]?.sideEffects).toEqual({ kind: "none" });
    expect(received?.tools[0]?.sideEffects).not.toBe(echo.sideEffects);
    expect(Object.isFrozen(received?.tools[0]?.sideEffects)).toBe(true);
  });

  it("lets a tool with an effect act with its idempotency key, and refuses one without sideEffects", async () => {
    const sent: string[] = [];
    const refund = tool({
      name: "refund", description: "", inputSchema: z.object({ order: z.string() }), outputSchema: z.object({}),
      sideEffects: { kind: "writes", resource: resourceName("psp"), idempotencyKey: ({ order }) => order },
      run: async (_input, ctx) => { sent.push(ctx.idempotencyKey); return {}; },
    });
    const inner = new FakeLlmClient(new Map(), {
      withToolsScript: [
        { type: "tool_use", calls: [{ id: "c", name: "refund", input: { order: "o-1" } }] },
        { type: "final", content: {} },
      ],
    });
    const metered = createMeteredLlm(inner, { logger: collectLogs().logger });
    const ctx = makeNodeContext({ runId: makeRunId("run-1"), dagId: makeDagId("support"), llm: metered });

    expect((await metered.sendWithTools({ ...toolsReq(nodeA), tools: [refund] }, ctx)).ok).toBe(true);
    expect(sent).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);

    const { sideEffects: _undeclared, ...rest } = refund;
    const refused = await metered.sendWithTools({ ...toolsReq(nodeA), tools: [rest as typeof refund] }, ctx);
    expect(refused).toMatchObject({ ok: false, error: { kind: "validation" } });
    expect(sent).toHaveLength(1);
  });

  it("passes one frozen own-data snapshot to pricing and the provider", async () => {
    let received: LlmRequest<unknown> | undefined;
    const inner: LlmClient = {
      sendStructured: async (request) => {
        received = request;
        return ok({ output: null as never, rawText: "", ...tokensOnly(1, 0) });
      },
      sendWithTools: async () =>
        ok({ output: null as never, rawText: "", ...tokensOnly(1, 0) }),
    };
    const metered = createMeteredLlm(inner, { logger: collectLogs().logger });
    const source = pricedReq(nodeA, { kind: "static-prefix", ttl: "1h" });

    expect((await metered.sendStructured(source)).ok).toBe(true);
    expect(received).not.toBe(source);
    expect(Object.isFrozen(received)).toBe(true);
    expect(Object.isFrozen(received?.cache)).toBe(true);
    expect(received?.model).toBe(PRICED_MODEL);
  });
});

describe("metered-llm: diagnostic failures never replace LLM outcomes", () => {
  const throwingLogger: LogPort = {
    info() { throw Object.create(null); },
    warn() { throw Object.create(null); },
    error() { throw Object.create(null); },
  };

  it("preserves a successful call and a later budget refusal when logging throws", async () => {
    const { inner, calls } = fakeInner(10, 5);
    const metered = createMeteredLlm(inner, {
      limits: tokenBudget(10),
      logger: throwingLogger,
    });

    const succeeded = await metered.sendStructured(structuredReq(nodeA));
    const refused = await metered.sendStructured(structuredReq(nodeA));

    expect(succeeded.ok).toBe(true);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("llm-budget-exceeded");
    expect(calls).toHaveLength(1);
  });

  it("preserves a typed provider error when its diagnostic throws", async () => {
    const expected: FrameworkError = {
      kind: "transient",
      nodeId: nodeA,
      message: "provider unavailable",
    };
    const inner: LlmClient = {
      sendStructured: async () => err(expected),
      sendWithTools: async () => err(expected),
    };
    const metered = createMeteredLlm(inner, { logger: throwingLogger });

    expect(await metered.sendStructured(structuredReq(nodeA))).toEqual(err(expected));
  });

  it("returns a typed non-retriable failure for a hostile provider throw when logging throws", async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const inner: LlmClient = {
      sendStructured: async () => { throw revoked.proxy; },
      sendWithTools: async () => { throw revoked.proxy; },
    };
    const metered = createMeteredLlm(inner, { logger: throwingLogger });

    const result = await metered.sendStructured(structuredReq(nodeA));

    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "node-crash") throw new Error("expected node-crash");
    expect(result.error.nodeId).toBe(nodeA);
    expect(result.error.retriability).toBe("non-retriable");
  });
});

describe("metered-llm: attribution stamp (FR-001 / SC-001)", () => {
  it("emits a structured metering log with (dagId, runId, nodeId) on every successful call", async () => {
    const { inner } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { logger });

    await metered.sendStructured(structuredReq(nodeA));
    await metered.sendWithTools(toolsReq(nodeA), fakeCtx);

    const metered_logs = logs.filter((l) => l.msg === "llm.metered");
    expect(metered_logs.length).toBe(2);
    for (const log of metered_logs) {
      expect(log.data?.dagId).toBe(dagId as string);
      expect(log.data?.runId).toBe(runId as string);
      expect(log.data?.nodeId).toBe(nodeA as string);
      expect(log.data?.tokensIn).toBe(100);
      expect(log.data?.tokensOut).toBe(50);
    }
    expect(metered_logs[0]!.data?.operation).toBe("sendStructured");
    expect(metered_logs[1]!.data?.operation).toBe("sendWithTools");
  });

  it("aggregates cumulative tokens across calls (FR-004)", async () => {
    const { inner } = fakeInner(100, 50); // 150/call
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { logger });

    await metered.sendStructured(structuredReq(nodeA));
    await metered.sendStructured(structuredReq(nodeA));

    const cumulatives = logs.filter((l) => l.msg === "llm.metered").map((l) => cumulativeTokens(l.data));
    expect(cumulatives).toEqual([150, 300]);
  });
});

describe("metered-llm: pre-call refusal (FR-102 / FR-103)", () => {
  it("refuses with llm-budget-exceeded once cumulative >= budget, without calling inner", async () => {
    // budget 200; each call costs 150. Call 1 → cumulative 0 < 200 allow → 150.
    // Call 2 → cumulative 150 < 200 allow → 300 (the single overshoot).
    // Call 3 → cumulative 300 >= 200 refuse.
    const { inner, calls } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(200), logger });

    const r1 = await metered.sendStructured(structuredReq(nodeA));
    const r2 = await metered.sendStructured(structuredReq(nodeA));
    const r3 = await metered.sendStructured(structuredReq(nodeA));

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true); // the accepted overshoot
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.error.kind).toBe("llm-budget-exceeded");
      if (r3.error.kind === "llm-budget-exceeded") {
        expect(r3.error.runId).toBe(runId);
        expect(r3.error.nodeId).toBe(nodeA);
        expect(observedOf(r3.error.cause)).toBe(300);
        expect(r3.error.cause.ceiling.limit).toBe(200);
      }
    }

    // SC-004 / FR-105: the refused call NEVER reached the inner client (no round trip).
    expect(calls.length).toBe(2);
    expect(logs.some((l) => l.level === "warn" && l.msg.includes("budget exceeded"))).toBe(true);
  });

  it("allows one sequential crossing call (FR-104), then refuses the next", async () => {
    const { inner, calls } = fakeInner(1000, 0); // one call exceeds any small budget
    const { logger } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(500), logger });

    const r1 = await metered.sendStructured(structuredReq(nodeA)); // 0 < 500 → allow, → 1000
    const r2 = await metered.sendStructured(structuredReq(nodeA)); // 1000 >= 500 → refuse

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    expect(calls.length).toBe(1); // exactly one call past budget
  });

  it("records the call but no tokens for a failed inner call carrying no usage", async () => {
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(failingWithoutUsage(), { limits: tokenBudget(100), logger });

    const r1 = await metered.sendStructured(structuredReq(nodeA));
    expect(r1.ok).toBe(false);
    const meteredLog = logs.find((l) => l.msg === "llm.metered");
    expect(meteredLog?.data?.tokensIn).toBe(0);
    expect(meteredLog?.data?.tokensOut).toBe(0);
    expect(cumulativeTokens(meteredLog?.data)).toBe(0);
    expect(cumulativeCalls(meteredLog?.data)).toBe(1);
    const failLog = logs.find((l) => l.msg === "llm.call-failed");
    expect(failLog).toBeDefined();
    expect(failLog?.level).toBe("warn");
    expect(failLog?.data?.errorKind).toBe("transient");
    expect(failLog?.data?.operation).toBe("sendStructured");

    // Token usage is unknowable, so the next token-budgeted attempt fails closed.
    const r2 = await metered.sendStructured(structuredReq(nodeA));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.kind).toBe("llm-budget-exceeded");
  });

  it("records the call but no tokens for failed sendWithTools without usage", async () => {
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(failingWithoutUsage(), { limits: tokenBudget(100), logger });

    const r1 = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);
    expect(r1.ok).toBe(false);
    const meteredLog = logs.find((l) => l.msg === "llm.metered");
    expect(cumulativeTokens(meteredLog?.data)).toBe(0);
    expect(cumulativeCalls(meteredLog?.data)).toBe(1);
    expect(logs.some((l) => l.msg === "llm.call-failed" && l.data?.operation === "sendWithTools")).toBe(true);

    // Unknown usage closes the token-budgeted run before another provider call.
    const r2 = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.kind).toBe("llm-budget-exceeded");
  });
});

describe("metered-llm: failed calls still burn budget (CRITICAL-1 / FR-001)", () => {
  // A failing inner client whose error carries partial usage — emulates a
  // multi-turn `sendWithTools` loop that consumed real tokens across turns
  // before crashing (iteration-limit / parse failure / deadline).
  const failingWithUsage = (
    kind: "node-crash" | "transient" | "aborted",
    tokensIn: number,
    tokensOut: number,
  ): LlmClient => {
    const makeErr = (nodeId: NodeId): FrameworkError =>
      kind === "aborted"
        ? { kind: "aborted", reason: "signal", usage: tokensOnly(tokensIn, tokensOut) }
        : kind === "transient"
          ? {
              kind: "transient",
              nodeId,
              message: "deadline",
              usage: tokensOnly(tokensIn, tokensOut),
            }
          : {
              kind: "node-crash",
              nodeId,
              message: "iteration limit",
              retriability: "non-retriable",
              usage: tokensOnly(tokensIn, tokensOut),
            };
    return {
      sendStructured: async (req) =>
        err(makeErr(req.nodeId)),
      sendWithTools: async (req) =>
        err(makeErr(req.nodeId)),
    };
  };

  it("accumulates the consumed tokens of a FAILED multi-turn sendWithTools into the meter", async () => {
    const inner = failingWithUsage("node-crash", 400, 200); // 600 burned
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { logger });

    const r = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);
    expect(r.ok).toBe(false);

    // The burned tokens were metered on the failure path.
    const metered_log = logs.find((l) => l.msg === "llm.metered");
    expect(metered_log).toBeDefined();
    expect(metered_log?.data?.tokensIn).toBe(400);
    expect(metered_log?.data?.tokensOut).toBe(200);
    expect(cumulativeTokens(metered_log?.data)).toBe(600);
    expect(metered_log?.data?.operation).toBe("sendWithTools");

    // And the failure is logged with the deltas present (CRITICAL-2).
    const failLog = logs.find((l) => l.msg === "llm.call-failed");
    expect(failLog?.data?.errorKind).toBe("node-crash");
    expect(failLog?.data?.tokensIn).toBe(400);
    expect(failLog?.data?.tokensOut).toBe(200);
  });

  it("a failed call's burned tokens count toward the budget (no bypass on rerun)", async () => {
    // budget 500; a single failed loop burns 600 → cumulative 600 >= 500.
    const inner = failingWithUsage("node-crash", 600, 0);
    const { logger } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(500), logger });

    // First (failing) call is allowed: cumulative 0 < 500. It burns 600.
    const r1 = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.kind).toBe("node-crash");

    // The NEXT call is now refused: the failed call's tokens counted toward the
    // budget, so the budget can no longer be bypassed by a crashing loop.
    const r2 = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.kind).toBe("llm-budget-exceeded");
      if (r2.error.kind === "llm-budget-exceeded") {
        expect(observedOf(r2.error.cause)).toBe(600);
        expect(r2.error.cause.ceiling.limit).toBe(500);
      }
    }
  });

  it("attributes partial usage on transient and aborted failures too", async () => {
    for (const kind of ["transient", "aborted"] as const) {
      const inner = failingWithUsage(kind, 50, 25);
      const { logger, logs } = collectLogs();
      const metered = createMeteredLlm(inner, { logger });
      const r = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);
      expect(r.ok).toBe(false);
      const metered_log = logs.find((l) => l.msg === "llm.metered");
      expect(cumulativeTokens(metered_log?.data)).toBe(75);
    }
  });

  it("attributes partial usage on a FAILED sendStructured too (the structured arm of settle)", async () => {
    // The settle() failure-path attribution is shared by both operations, but
    // every other test here drives it through sendWithTools. This pins the
    // sendStructured arm: an Err carrying partial usage must still be metered
    // and stamped with operation "sendStructured".
    const inner = failingWithUsage("transient", 80, 40); // 120 burned
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { logger });

    const r = await metered.sendStructured(structuredReq(nodeA));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("transient");

    const metered_log = logs.find((l) => l.msg === "llm.metered");
    expect(metered_log).toBeDefined();
    expect(metered_log?.data?.operation).toBe("sendStructured");
    expect(metered_log?.data?.tokensIn).toBe(80);
    expect(metered_log?.data?.tokensOut).toBe(40);
    expect(cumulativeTokens(metered_log?.data)).toBe(120);

    // The failure line carries the same deltas and the structured operation.
    const failLog = logs.find((l) => l.msg === "llm.call-failed");
    expect(failLog?.data?.operation).toBe("sendStructured");
    expect(failLog?.data?.errorKind).toBe("transient");
    expect(failLog?.data?.tokensIn).toBe(80);
    expect(failLog?.data?.tokensOut).toBe(40);
  });

  it("a failed sendStructured's burned tokens count toward the budget (structured-arm bypass guard)", async () => {
    // Mirror of the sendWithTools no-bypass test for the structured arm: a
    // single failed structured call burns over budget, so the NEXT call is
    // refused — a crashing structured call cannot bypass the per-run budget.
    const inner = failingWithUsage("node-crash", 600, 0);
    const { logger } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(500), logger });

    const r1 = await metered.sendStructured(structuredReq(nodeA));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.kind).toBe("node-crash");

    const r2 = await metered.sendStructured(structuredReq(nodeA));
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.kind).toBe("llm-budget-exceeded");
      if (r2.error.kind === "llm-budget-exceeded") {
        expect(observedOf(r2.error.cause)).toBe(600);
        expect(r2.error.cause.ceiling.limit).toBe(500);
      }
    }
  });
});

describe("metered-llm: metering log limits field (advisory)", () => {
  it("carries the declared ceilings when set and omits the field when unset", async () => {
    const { inner } = fakeInner(10, 5);

    const withBudget = collectLogs();
    const m1 = createMeteredLlm(inner, { limits: tokenBudget(1000), logger: withBudget.logger });
    await m1.sendStructured(structuredReq(nodeA));
    const l1 = withBudget.logs.find((l) => l.msg === "llm.metered");
    expect(l1?.data).toHaveProperty("limits", ["tokens:1000"]);

    const noBudget = collectLogs();
    const m2 = createMeteredLlm(inner, { logger: noBudget.logger });
    await m2.sendStructured(structuredReq(nodeA));
    const l2 = noBudget.logs.find((l) => l.msg === "llm.metered");
    // Absent, not `undefined`: an operator filtering on the field must be able
    // to tell "no budget declared" from "budget declared as nothing".
    expect(l2?.data).not.toHaveProperty("limits");
  });
});

// ── Concurrency reservation (review I1 / SC-003) ────────────────────────────

/** An inner client whose calls take a tick to settle, so a burst genuinely
 * overlaps before any call updates the meter. */
const delayedInner = (tokensIn: number, tokensOut: number, delayMs: number) => {
  const calls: NodeId[] = [];
  const inner: LlmClient = {
    sendStructured: async <O>(req: LlmRequest<O>) => {
      calls.push(req.nodeId);
      await new Promise((r) => setTimeout(r, delayMs));
      return ok({
        output: {} as O,
        ...tokensOnly(tokensIn, tokensOut),
        rawText: "",
      }) as Result<LlmResponse<O>, FrameworkError>;
    },
    sendWithTools: async <O>(req: SendWithToolsRequest<O>, _ctx: NodeContext) => {
      calls.push(req.nodeId);
      await new Promise((r) => setTimeout(r, delayMs));
      return ok({
        output: {} as O,
        ...tokensOnly(tokensIn, tokensOut),
        rawText: "",
      }) as Result<LlmResponse<O>, FrameworkError>;
    },
  };
  return { inner, calls };
};

describe("metered-llm: the refusal names its ceiling and its basis (errors.ts contract)", () => {
  it("a sequential refusal reports `basis: settled` and a figure that reconciles against the llm.metered log", async () => {
    // Budget 200; each call costs 150. Call 1 settles at 150; call 2 is the
    // single overshoot settling at 300; call 3 is refused. A `settled` refusal
    // must reconcile EXACTLY against the last `llm.metered` line — that is what
    // makes the figure usable for reconciliation at all.
    const { inner } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(200), logger });

    await metered.sendStructured(structuredReq(nodeA));
    await metered.sendStructured(structuredReq(nodeA));
    const refused = await metered.sendStructured(structuredReq(nodeA));

    const settledCumulatives = logs
      .filter((l) => l.msg === "llm.metered")
      .map((l) => cumulativeTokens(l.data));
    expect(settledCumulatives).toEqual([150, 300]);

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.basis).toBe("settled");
      expect(observedOf(refused.error.cause)).toBe(300); // reconciles with the log
      expect(refused.error.cause.ceiling).toEqual({ kind: "tokens", limit: 200 });
    } else {
      throw new Error("expected llm-budget-exceeded");
    }
  });

  it("a RESERVATION-triggered refusal says so — `basis: projected`, with the settled figure in the log", async () => {
    // The contract this replaces reported a SETTLED figure on an error the
    // PROJECTION had caused, reconciled only by a comment: an operator seeing
    // `cumulative 100 >= budget 250` had no way to tell why it refused, because
    // on its face it had not. The error now states its basis, so the figure and
    // the reason agree by construction.
    //
    // Budget 250, each call 100 tokens, calls take a tick to settle. The warm-up
    // settles 100 and teaches the per-call estimate. A burst of 5 then admits 2
    // and refuses 3: settled 100 + 2 in flight x 100 projects to 300 >= 250.
    const { inner } = delayedInner(100, 0, 10);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(250), logger });

    expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true); // settled 100

    const results = await Promise.all(
      Array.from({ length: 5 }, () => metered.sendStructured(structuredReq(nodeA))),
    );
    const refusals = results.filter((r) => !r.ok);
    expect(refusals.length).toBe(3);
    for (const r of refusals) {
      if (r.ok) continue;
      expect(r.error.kind).toBe("llm-budget-exceeded");
      if (r.error.kind === "llm-budget-exceeded") {
        expect(r.error.cause.basis).toBe("projected");
        expect(observedOf(r.error.cause)).toBe(300);
        expect(r.error.cause.ceiling.limit).toBe(250);
      }
    }
    // The SETTLED figure — the one that reconciles against the `llm.metered`
    // totals — is in the warn log alongside the in-flight count that explains
    // the gap between it and the projection.
    const warn = logs.find((l) => l.level === "warn" && l.msg.includes("budget exceeded"));
    expect((warn?.data?.["settled"] as { tokens?: number } | undefined)?.tokens).toBe(100);
    expect(warn?.data?.["inFlight"]).toBe(2);
    expect(warn?.data?.["basis"]).toBe("projected");
  });
});

describe("metered-llm: concurrency reservation bounds overshoot (I1/SC-003)", () => {
  it("a parallel burst does NOT all pass a stale pre-settle cumulative — admissions are bounded by the in-flight reservation", async () => {
    // budget 250, each call 100 tokens. After one settled call the per-call
    // estimate is learned (100), so a following burst reserves it and only admits
    // until cumulative+reserved reaches budget — overshoot ≈ one call, not N.
    const { inner, calls } = delayedInner(100, 0, 10);
    const { logger } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(250), logger });

    // Warm up: one settled call so the reservation estimate is learned.
    expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true); // cumulative 100

    // Fire 5 in parallel. Admit is synchronous and runs in order before any inner
    // call settles: cumulative 100 → admit (reserve 100, proj 100) → admit (proj
    // 200) → refuse (proj 300 ≥ 250) ×3. So 2 admitted, 3 refused.
    const results = await Promise.all(Array.from({ length: 5 }, () => metered.sendStructured(structuredReq(nodeA))));
    const admitted = results.filter((r) => r.ok).length;
    const refused = results.filter((r) => !r.ok).length;

    expect(admitted).toBe(2);
    expect(refused).toBe(3);
    // Without the reservation all 5 would have been delegated (1 warm-up + 5 = 6).
    expect(calls.length).toBe(1 + admitted);
    // Every refusal is the typed budget error.
    for (const r of results) {
      if (!r.ok) expect(r.error.kind).toBe("llm-budget-exceeded");
    }
  });
});

// ── Throwing inner client (port-contract violation) ─────────────────────────

describe("metered-llm: a THROWING inner client returns a typed error and releases its reservation", () => {
  /** An inner client that throws (violating the settled-Result port contract). */
  const throwingInner = (): LlmClient => ({
    sendStructured: async () => {
      throw new Error("inner client exploded");
    },
    sendWithTools: async () => {
      throw new Error("inner client exploded");
    },
  });

  it.each([
    [
      "sendStructured",
      (client: LlmClient) => client.sendWithTools(toolsReq(nodeA), fakeCtx),
      (client: LlmClient) => client.sendStructured(structuredReq(nodeA)),
    ],
    [
      "sendWithTools",
      (client: LlmClient) => client.sendStructured(structuredReq(nodeA)),
      (client: LlmClient) => client.sendWithTools(toolsReq(nodeA), fakeCtx),
    ],
  ] as const)(
    "%s returns non-retriable node-crash, logs through settlement, and releases its reservation",
    async (operation, warmUp, invoke) => {
      // budget 30, per-call 15: warm up to learn the estimate, then the throwing
      // call reserves 15. A leaked reservation would refuse the later call.
      const { inner: good } = fakeInner(10, 5);
      const throwing = throwingInner();
      let throwNext = true;
      const composite: LlmClient = {
        sendStructured: (req) => {
          if (operation === "sendStructured" && throwNext) {
            throwNext = false;
            return throwing.sendStructured(req);
          }
          return good.sendStructured(req);
        },
        sendWithTools: (req, ctx) => {
          if (operation === "sendWithTools" && throwNext) {
            throwNext = false;
            return throwing.sendWithTools(req, ctx);
          }
          return good.sendWithTools(req, ctx);
        },
      };
      const { logger, logs } = collectLogs();
      const callLimits = ceilings([{ kind: "calls", limit: 10 }])!;
      const metered = createMeteredLlm(composite, { limits: callLimits, logger });

      expect((await warmUp(metered)).ok).toBe(true);
      const failed = await invoke(metered);

      expect(failed.ok).toBe(false);
      if (failed.ok || failed.error.kind !== "node-crash") throw new Error("expected node-crash");
      expect(failed.error.nodeId).toBe(nodeA);
      expect(failed.error.retriability).toBe("non-retriable");
      expect(failed.error.message).toContain("inner client exploded");

      const line = logs.find((entry) => entry.msg === "llm.call-failed");
      expect(line?.data?.operation).toBe(operation);
      expect(line?.data?.errorKind).toBe("node-crash");
      expect(line?.data?.runId).toBe(runId as string);
      expect(line?.data?.nodeId).toBe(nodeA as string);

      expect((await invoke(metered)).ok).toBe(true);
    },
  );

  it("a throw records one call and zero tokens because usage is unknowable", async () => {
    // The authority cannot recover usage from a thrown client, but the delegated
    // attempt still consumes the calls axis and is settled before returning the
    // typed node-crash.
    const { inner: good } = fakeInner(10, 5);
    const { logger, logs } = collectLogs();

    const throwing = throwingInner();
    let throwNext = true;
    const composite: LlmClient = {
      sendStructured: (req) => {
        if (throwNext) {
          throwNext = false;
          return throwing.sendStructured(req);
        }
        return good.sendStructured(req);
      },
      sendWithTools: (req, ctx) => good.sendWithTools(req, ctx),
    };
    const metered = createMeteredLlm(composite, { logger });

    const failed = await metered.sendStructured(structuredReq(nodeA));
    expect(failed.ok).toBe(false);

    expect(logs.some((l) => l.msg === "llm.call-failed" && l.data?.errorKind === "node-crash")).toBe(true);
    const failedMeter = logs.find((l) => l.msg === "llm.metered");
    expect(cumulativeTokens(failedMeter?.data)).toBe(0);
    expect(cumulativeCalls(failedMeter?.data)).toBe(1);

    const after = await metered.sendStructured(structuredReq(nodeA));
    expect(after.ok).toBe(true);
    const meteredLogs = logs.filter((l) => l.msg === "llm.metered");
    expect(cumulativeTokens(meteredLogs[1]?.data)).toBe(15);
    expect(cumulativeCalls(meteredLogs[1]?.data)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Prompt-cache split on the structured log lines
//
// The cache figures are why two runs with identical token totals can differ by
// an order of magnitude in spend, so an operator reading `llm.metered` needs
// them. They are also the fields most likely to be silently dropped: they were
// added to two separate log calls, and nothing else asserts either one.
// ---------------------------------------------------------------------------

/** An inner client whose successful response carries a provider cache split. */
const cachingInner = (usage: {
  tokensIn: number;
  tokensOut: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
}): LlmClient => ({
  sendStructured: async <O>() =>
    ok({ output: {} as O, ...usage, rawText: "" }) as Result<LlmResponse<O>, FrameworkError>,
  sendWithTools: async <O>() =>
    ok({ output: {} as O, ...usage, rawText: "" }) as Result<LlmResponse<O>, FrameworkError>,
});

describe("metered-llm: prompt-cache split on log lines", () => {
  const cachedUsage = {
    tokensIn: 1000,
    tokensOut: 50,
    cacheWriteTokens: 200,
    cacheReadTokens: 700,
  };

  it("carries the cache split on the llm.metered success line", async () => {
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(cachingInner(cachedUsage), { logger });

    await metered.sendStructured(structuredReq(nodeA));

    const log = logs.find((l) => l.msg === "llm.metered");
    expect(log).toBeDefined();
    expect(log?.data?.cacheWriteTokens).toBe(200);
    expect(log?.data?.cacheReadTokens).toBe(700);
    // `tokensIn` stays the INCLUSIVE prompt total, so the cumulative a budget
    // reads is unchanged by the split.
    expect(log?.data?.tokensIn).toBe(1000);
    expect(cumulativeTokens(log?.data)).toBe(1050);
  });

  it("reports zeroes rather than omitting the fields for an uncached call", async () => {
    const { inner } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { logger });

    await metered.sendStructured(structuredReq(nodeA));

    const log = logs.find((l) => l.msg === "llm.metered");
    expect(log?.data?.cacheWriteTokens).toBe(0);
    expect(log?.data?.cacheReadTokens).toBe(0);
  });

  it("carries the cache split on the llm.call-failed partial-usage line", async () => {
    const failing: LlmClient = {
      sendStructured: async (req) =>
        err({
          kind: "node-crash",
          nodeId: req.nodeId,
          message: "iteration limit",
          retriability: "non-retriable",
          usage: cachedUsage,
        }),
      sendWithTools: async (req) =>
        err({
          kind: "node-crash",
          nodeId: req.nodeId,
          message: "iteration limit",
          retriability: "non-retriable",
          usage: cachedUsage,
        }),
    };
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(failing, { logger });

    await metered.sendStructured(structuredReq(nodeA));

    const failed = logs.find((l) => l.msg === "llm.call-failed");
    expect(failed).toBeDefined();
    expect(failed?.data?.cacheWriteTokens).toBe(200);
    expect(failed?.data?.cacheReadTokens).toBe(700);
    // And the failed call's cached tokens were still metered against the run.
    const metered_log = logs.find((l) => l.msg === "llm.metered");
    expect(metered_log?.data?.cacheReadTokens).toBe(700);
  });
});

// ── Cost-denominated ceilings (F3) ──────────────────────────────────────────

/** A priced model, so the decorator can compute a real dollar figure. */
const PRICED_MODEL = "gpt-4o"; // 2.5 in / 10.0 out per 1M

const pricedReq = (nodeId: NodeId, cache?: SingleShotCachePolicy): LlmRequest<unknown> => ({
  system: "s",
  user: "u",
  model: PRICED_MODEL,
  schema: z.unknown(),
  nodeId,
  ...(cache !== undefined ? { cache } : {}),
});

const usdBudget = (dollars: number): Ceilings => {
  const c = ceilings([{ kind: "usd", limit: usdToMicros(dollars) } as Ceiling]);
  if (c === undefined) throw new Error("expected non-empty ceilings");
  return c;
};

describe("metered-llm: composition owns fixed pricing identity", () => {
  it("retains the composed model when the caller mutates its original policy object", async () => {
    const { inner, calls } = fakeInner(1, 0);
    const fixedPricing = { kind: "fixed" as const, model: llmModelId(PRICED_MODEL) };
    const metered = createMeteredLlmClient(
      inner,
      "llm",
      createTestAuthority({ logger: collectLogs().logger }),
      fixedPricing,
    );

    fixedPricing.model = llmModelId("gpt-4o-mini");
    const conflicting = await metered.sendStructured({
      ...pricedReq(nodeA),
      model: fixedPricing.model,
    });

    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.error.kind).toBe("validation");
    expect(calls).toHaveLength(0);
    expect((await metered.sendStructured(pricedReq(nodeA))).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe("metered-llm: a dollar ceiling sees what a token ceiling cannot (F3/P1)", () => {
  // 400k prompt tokens per call on claude-opus-4-8 = $2.00 uncached.
  const UNCACHED = { tokensIn: 400_000, tokensOut: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
  // The same 400k tokens, served from cache at 0.1x = $0.20.
  const CACHED = { tokensIn: 400_000, tokensOut: 0, cacheWriteTokens: 0, cacheReadTokens: 400_000 };

  it("refuses an expensive run and admits a cached one at IDENTICAL token counts", async () => {
    // This is the whole reason the budget is denominated in money. Both clients
    // report the same `tokensIn`, so a token ceiling treats them identically —
    // and one costs ten times the other.
    const budget = usdBudget(3);
    const req = { ...pricedReq(nodeA), model: "claude-opus-4-8" };

    const cold = createMeteredLlm(cachingInner(UNCACHED), {
      limits: budget, logger: collectLogs().logger,
    });
    expect((await cold.sendStructured(req)).ok).toBe(true); // → $2.00 settled
    expect((await cold.sendStructured(req)).ok).toBe(true); // → $4.00, the overshoot
    expect((await cold.sendStructured(req)).ok).toBe(false); // $4.00 >= $3.00

    const warm = createMeteredLlm(cachingInner(CACHED), {
      limits: budget, logger: collectLogs().logger,
    });
    // Ten cached calls cost $2.00 in total and stay under the same ceiling that
    // the uncached client reached in two.
    for (let i = 0; i < 10; i += 1) {
      expect((await warm.sendStructured(req)).ok).toBe(true);
    }
  });

  it("names the usd ceiling and the dollar figures on the refusal", async () => {
    const { logger } = collectLogs();
    const metered = createMeteredLlm(cachingInner(UNCACHED), {
      limits: usdBudget(0.5), logger,
    });

    expect((await metered.sendStructured(pricedReq(nodeA))).ok).toBe(true); // $1.00, the overshoot
    const refused = await metered.sendStructured(pricedReq(nodeA));

    expect(refused.ok).toBe(false);
    if (refused.ok || refused.error.kind !== "llm-budget-exceeded") throw new Error("expected refusal");
    expect(refused.error.cause.ceiling.kind).toBe("usd");
    expect(refused.error.cause.ceiling.limit).toBe(usdToMicros(0.5));
    expect(observedOf(refused.error.cause)).toBe(usdToMicros(1));
  });

  it("charges the 1h write premium when the request declared it", async () => {
    // The TTL is read off the request the node actually sent, not assumed: a 1h
    // entry costs 2.0x where a 5m one costs 1.25x, and at a dollar ceiling that
    // difference decides whether the next call runs.
    const writeUsage = { tokensIn: 400_000, tokensOut: 0, cacheWriteTokens: 400_000, cacheReadTokens: 0 };
    const priceOf = async (cache: SingleShotCachePolicy): Promise<number> => {
      const { logger, logs } = collectLogs();
      const metered = createMeteredLlm(cachingInner(writeUsage), { logger });
      await metered.sendStructured(pricedReq(nodeA, cache));
      const log = logs.find((l) => l.msg === "llm.metered");
      return (log?.data?.["call"] as { usdMicros?: number } | undefined)?.usdMicros ?? 0;
    };

    const short = await priceOf({ kind: "static-prefix", ttl: "5m" });
    const long = await priceOf({ kind: "static-prefix", ttl: "1h" });
    expect(long).toBeGreaterThan(short);
    expect(long / short).toBeCloseTo(2.0 / 1.25, 5);
  });
});

describe("metered-llm: an unpriced model fails closed under a dollar ceiling (FR-B-004)", () => {
  it("refuses both operations on their FIRST call and names the model to price", async () => {
    // Cost cannot be evaluated, so it cannot be shown to be under the limit.
    // Treating it as zero would make "use a model nobody priced" the cheapest
    // possible way past a dollar budget.
    const { inner, calls } = fakeInner(10, 5); // model "m" — no price-table entry
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: usdBudget(100), logger });

    const refused = [
      await metered.sendStructured(structuredReq(nodeA)),
      await metered.sendWithTools(toolsReq(nodeA), fakeCtx),
    ];

    for (const result of refused) {
      expect(result.ok).toBe(false);
      if (result.ok || result.error.kind !== "llm-budget-exceeded") {
        throw new Error("expected refusal");
      }
      expect(result.error.cause.kind).toBe("unpriced");
      if (result.error.cause.kind === "unpriced") {
        expect([...result.error.cause.models]).toEqual(["m"]);
      }
    }
    expect(calls.length).toBe(0); // neither refusal reached the provider

    const warns = logs.filter((l) => l.level === "warn" && l.msg.includes("budget exceeded"));
    expect(warns).toHaveLength(2);
    expect(warns.every((warn) => String(warn.data?.["reason"]).includes("no price-table entry")))
      .toBe(true);
  });

  it("treats inherited Object names as unpriced rather than price-table entries", async () => {
    const { inner, calls } = fakeInner(10, 5);
    const metered = createMeteredLlm(inner, {
      limits: usdBudget(100),
      logger: collectLogs().logger,
    });

    const result = await metered.sendStructured({
      ...structuredReq(nodeA),
      model: "toString",
    });

    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "llm-budget-exceeded") {
      expect(result.error.cause.kind).toBe("unpriced");
    }
    expect(calls).toHaveLength(0);
  });

  it("runs an unpriced model normally under token-only ceilings (FR-B-005)", async () => {
    // Fail-closed applies where something is unknown. A token ceiling is
    // perfectly evaluable on an unpriced model.
    const { inner } = fakeInner(10, 5);
    const { logger } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(10_000), logger });
    for (let i = 0; i < 5; i += 1) {
      expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true);
    }
  });

  it("treats pricingModel { kind: 'unpriced' } as unpriced even when req.model is in PRICE_TABLE", async () => {
    const { inner, calls } = fakeInner(10, 5);
    const { logger } = collectLogs();
    const metered = createMeteredLlmClient(
      inner,
      "llm",
      createTestAuthority({ limits: usdBudget(100), logger }),
      { kind: "unpriced" },
    );

    const refused = await metered.sendStructured({ ...structuredReq(nodeA), model: PRICED_MODEL });
    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.kind).toBe("unpriced");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("metered-llm: both operations share one accounting path", () => {
  it("draws sendStructured and sendWithTools on the same run budget", async () => {
    // The two used to be separate copies of the admit/settle/release sequence.
    // A budget one operation can bypass is not a budget, so the shared meter is
    // asserted through BOTH entry points rather than either alone.
    const { inner, calls } = fakeInner(100, 0);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(inner, { limits: tokenBudget(250), logger });

    expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true); // 100
    expect((await metered.sendWithTools(toolsReq(nodeA), fakeCtx)).ok).toBe(true); // 200
    expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true); // 300, the overshoot
    const refused = await metered.sendWithTools(toolsReq(nodeA), fakeCtx);

    expect(refused.ok).toBe(false);
    expect(calls.length).toBe(3);
    // Both operations appear on the metering lines under one cumulative.
    const ops = logs.filter((l) => l.msg === "llm.metered").map((l) => l.data?.["operation"]);
    expect(ops).toEqual(["sendStructured", "sendWithTools", "sendStructured"]);
    expect(logs.filter((l) => l.msg === "llm.metered").map((l) => cumulativeTokens(l.data))).toEqual([
      100, 200, 300,
    ]);
  });

  it("carries the call price and the running cost on every metering line", async () => {
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(
      cachingInner({ tokensIn: 400_000, tokensOut: 0, cacheWriteTokens: 0, cacheReadTokens: 0 }),
      { logger },
    );

    await metered.sendStructured(pricedReq(nodeA));
    await metered.sendStructured(pricedReq(nodeA));

    const lines = logs.filter((l) => l.msg === "llm.metered");
    const costs = lines.map((l) => (l.data?.["cumulative"] as { usdMicros?: number }).usdMicros);
    expect(costs).toEqual([usdToMicros(1), usdToMicros(2)]);
    expect((lines[0]?.data?.["call"] as { usdMicros?: number }).usdMicros).toBe(usdToMicros(1));
    expect(lines[0]?.data?.["effectiveModel"]).toBe(PRICED_MODEL);
  });
});

describe("metered-llm: the metering log carries figures, never content", () => {
  it("never puts model output, thinking, or raw text on the llm.metered line", async () => {
    // `LlmResponse extends TokenUsage`, so a response is structurally a valid
    // usage value — and passing it whole to a function that SPREADS it put the
    // model's output and chain-of-thought onto an info-level log line, with
    // none of the redaction the span path applies to the same content.
    // One definition of "a response carrying content", so the two arms cannot
    // drift and leave one of them asserting against a different payload.
    const leakyResponse = <O>(): Result<LlmResponse<O>, FrameworkError> =>
      ok({
        output: { secret: "PII-BEARING-OUTPUT" } as O,
        thinking: "CHAIN-OF-THOUGHT",
        rawText: "RAW-MODEL-TEXT",
        ...tokensOnly(10, 5),
      });
    const leaky: LlmClient = {
      sendStructured: async <O>() => leakyResponse<O>(),
      sendWithTools: async <O>() => leakyResponse<O>(),
    };

    const { logger, logs } = collectLogs();
    const metered = createMeteredLlm(leaky, { logger });
    await metered.sendStructured(structuredReq(nodeA));
    await metered.sendWithTools(toolsReq(nodeA), fakeCtx);

    const metering = logs.filter((l) => l.msg === "llm.metered");
    expect(metering).toHaveLength(2);
    for (const line of metering) {
      expect(line.data).not.toHaveProperty("output");
      expect(line.data).not.toHaveProperty("thinking");
      expect(line.data).not.toHaveProperty("rawText");
      expect(JSON.stringify(line.data)).not.toContain("PII-BEARING-OUTPUT");
      expect(JSON.stringify(line.data)).not.toContain("CHAIN-OF-THOUGHT");
      expect(JSON.stringify(line.data)).not.toContain("RAW-MODEL-TEXT");
      // The figures it exists to carry are still all there.
      expect(line.data?.["tokensIn"]).toBe(10);
      expect(line.data?.["tokensOut"]).toBe(5);
      expect(line.data?.["cacheWriteTokens"]).toBe(0);
      expect(line.data?.["cacheReadTokens"]).toBe(0);
    }
  });
});

describe("metered-llm: a failed ledger append is LOUD, and its severity says why", () => {
  // The severity split is a deliberate, documented policy (ADR-0083): under a
  // declared budget a lost append means an operator is relying on a guarantee
  // that just stopped holding, so it is an `error`; with no budget nothing is
  // being protected and it is a `warn`. It was previously asserted nowhere —
  // `llm.ledger-write-failed` appeared exactly once in the repo, at the
  // production call site — so a swapped condition or a dropped log would have
  // been invisible.
  const brokenLedger: SpendLedgerPort = {
    metadata: memoryLedgerMetadata,
    read: async () => ok(NO_SPEND),
    add: async () => err({ kind: "redis-unavailable", operation: "spend-ledger add" }),
  };

  const meteredWith = (limits?: Ceilings) => {
    const { inner } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlmWithDeps(inner, {
      dagId,
      runId,
      ledger: brokenLedger,
      hydrated: { kind: "known", spend: NO_SPEND },
      ...(limits !== undefined ? { limits } : {}),
      logger,
    });
    return { metered, logs };
  };

  it("logs at ERROR and fails non-retriably under a declared budget", async () => {
    const { metered, logs } = meteredWith(tokenBudget(1_000_000));
    const result = await metered.sendStructured(structuredReq(nodeA));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("node-crash");

    const line = logs.find((l) => l.msg === "llm.ledger-write-failed");
    expect(line).toBeDefined();
    expect(line?.level).toBe("error");
  });

  it("logs at WARN with no budget — nothing was being protected", async () => {
    const { metered, logs } = meteredWith();
    expect((await metered.sendStructured(structuredReq(nodeA))).ok).toBe(true);

    const line = logs.find((l) => l.msg === "llm.ledger-write-failed");
    expect(line).toBeDefined();
    expect(line?.level).toBe("warn");
  });

  it("carries the attribution triple, the reason, and the spend that went unrecorded", async () => {
    // Without the unrecorded figure the line says something went wrong but not
    // how much a reconciliation is now off by.
    const { metered, logs } = meteredWith(tokenBudget(1_000_000));
    await metered.sendStructured(structuredReq(nodeA));

    const line = logs.find((l) => l.msg === "llm.ledger-write-failed");
    expect(line?.data?.["dagId"]).toBe(dagId as string);
    expect(line?.data?.["runId"]).toBe(runId as string);
    expect(line?.data?.["nodeId"]).toBe(nodeA as string);
    expect(String(line?.data?.["reason"] ?? "")).toContain("spend-ledger add");
    expect((line?.data?.["unrecorded"] as { tokens?: number } | undefined)?.tokens).toBe(150);
  });

  it("fences a throwing ledger append as a non-retriable budgeted failure", async () => {
    const throwingLedger: SpendLedgerPort = {
      metadata: memoryLedgerMetadata,
      read: async () => ok(NO_SPEND),
      add: async () => { throw new Error("adapter rejected append"); },
    };
    const { inner } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlmWithDeps(inner, {
      dagId,
      runId,
      ledger: throwingLedger,
      hydrated: { kind: "known", spend: NO_SPEND },
      limits: tokenBudget(1_000),
      logger,
    });

    const result = await metered.sendStructured(structuredReq(nodeA));

    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "node-crash") throw new Error("expected node-crash");
    expect(result.error.retriability).toBe("non-retriable");
    expect(result.error.message).toContain("could not be durably recorded");
    expect(logs.filter((line) => line.msg === "llm.ledger-write-failed")).toHaveLength(1);
    expect(logs.some((line) => line.msg === "llm.call-failed")).toBe(false);
    expect(String(logs.find((line) => line.msg === "llm.ledger-write-failed")?.data?.["reason"]))
      .toContain("SpendLedgerPort.add threw");
  });

  it("still meters IN PROCESS when the append fails — the budget holds for this slice", async () => {
    // Durability is what was lost, not enforcement. The in-process meter is
    // unaffected, so the ceiling still bites within the slice that failed.
    const { inner, calls } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlmWithDeps(inner, {
      dagId, runId, ledger: brokenLedger,
      hydrated: { kind: "known", spend: NO_SPEND },
      limits: tokenBudget(200), logger,
    });

    const failed = await metered.sendStructured(structuredReq(nodeA));
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.kind).toBe("node-crash");
    expect(calls.length).toBe(1);
    expect(logs.filter((l) => l.msg === "llm.ledger-write-failed").length).toBe(1);
  });

  it("appends the SETTLED spend to the ledger on the happy path", async () => {
    // The other half of the contract: what the log reports on failure is what
    // actually reaches the ledger on success.
    const ledger = createInMemorySpendLedger();
    const { inner } = fakeInner(100, 50);
    const { logger, logs } = collectLogs();
    const metered = createMeteredLlmWithDeps(inner, {
      dagId, runId, ledger,
      hydrated: { kind: "known", spend: NO_SPEND },
      logger,
    });

    await metered.sendStructured(structuredReq(nodeA));
    await metered.sendWithTools(toolsReq(nodeA), fakeCtx);

    const stored = await ledger.read(runId);
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;
    expect(stored.value.tokens).toBe(300);
    expect(stored.value.calls).toBe(2);
    expect(logs.some((l) => l.msg === "llm.ledger-write-failed")).toBe(false);
  });

  it("seeds the meter from hydrated spend — a resumed slice starts where it left off", async () => {
    // The decorator-level half of the park/resume guarantee the factory test
    // covers end-to-end.
    const { inner, calls } = fakeInner(100, 50);
    const { logger } = collectLogs();
    const metered = createMeteredLlmWithDeps(inner, {
      dagId, runId,
      ledger: createInMemorySpendLedger(),
      hydrated: { kind: "known", spend: pricedCall(500, 0 as never) },
      limits: tokenBudget(400),
      logger,
    });

    const refused = await metered.sendStructured(structuredReq(nodeA));
    expect(refused.ok).toBe(false);
    expect(calls.length).toBe(0); // refused before reaching the provider
  });
});

// ── Request-parameter validation at the boundary (round-13 A15) ─────────────
// `snapshotRequest` re-parses every field of an untrusted request before the
// call is admitted or metered. Prior tests covered `model` and hostile
// accessors; these cover the remaining branches — and, just as importantly,
// their HAPPY paths, so a validator that rejected everything would be caught
// too. Every rejection must land BEFORE provider egress and BEFORE admission,
// or a malformed request could still spend budget.

describe("metered-llm: request parameter validation", () => {
  const meteredWithSpy = () => {
    const { inner, calls } = fakeInner(1, 0);
    return { metered: createMeteredLlm(inner, { logger: collectLogs().logger }), calls };
  };

  const expectRejectedBeforeEgress = (
    result: Result<unknown, FrameworkError>,
    calls: readonly unknown[],
  ): void => {
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("validation");
    expect(calls).toHaveLength(0);
  };

  const without = (key: string, request: object): object => {
    const copy: Record<string, unknown> = { ...request };
    delete copy[key];
    return copy;
  };
  const structured = structuredReq(nodeA);
  const loop = toolsReq(nodeA);
  const echoLike = { name: "e", description: "", inputSchema: z.unknown(), outputSchema: z.unknown(), sideEffects: { kind: "none" }, run: async () => 1 };

  it.each([
    ["no system", without("system", structured), "request.system is required"],
    ["a user that is no string", { ...structured, user: 1 }, "request.user must be a string"],
    ["an empty model", { ...structured, model: "" }, "request.model must be a non-empty string"],
    ["no nodeId", without("nodeId", structured), "request.nodeId is required"],
    ["a nodeId that is no string", { ...structured, nodeId: 1 }, "request.nodeId must be a string"],
    ["a malformed nodeId", { ...structured, nodeId: "no spaces" }, "request.nodeId invalid"],
    ["no schema", without("schema", structured), "request.schema is required"],
    ["a schema that is no schema", { ...structured, schema: {} }, "request.schema must expose safeParse"],
    ["malformed thinking", { ...structured, thinking: { type: "enabled" } }, "request.thinking"],
    ["a cache policy for tool loops only", { ...structured, cache: { kind: "conversation", ttl: "5m" } }, "request.cache"],
    ["a signal that is null", { ...structured, signal: null }, "request.signal must be an object"],
    ["a signal that is text", { ...structured, signal: "abort" }, "request.signal must be an object"],
    ["a temperature that is text", { ...structured, temperature: "0" }, "request.temperature"],
    ["a temperature that is not finite", { ...structured, temperature: Number.NaN }, "request.temperature"],
    ["a temperature below 0", { ...structured, temperature: -0.1 }, "request.temperature"],
    ["a temperature above 1", { ...structured, temperature: 1.1 }, "request.temperature"],
    ["a tracer that is text", { ...structured, tracer: "t" }, "request.tracer"],
    ["no tools", without("tools", loop), "request.tools is required"],
    ["tools that are no list", { ...loop, tools: {} }, "request.tools must be an array"],
    ["a tool without sideEffects", { ...loop, tools: [without("sideEffects", echoLike)] }, "request.tools[0] must contain exactly"],
    ["sideEffects that are no object", { ...loop, tools: [echoLike, { ...echoLike, sideEffects: "none" }] }, "request.tools[1].sideEffects must be an object"],
    ["maxIterations of 0", { ...loop, maxIterations: 0 }, "request.maxIterations"],
    ["a fractional maxIterations", { ...loop, maxIterations: 1.5 }, "request.maxIterations"],
    ["a deadline that is text", { ...loop, deadlineMs: "1" }, "request.deadlineMs"],
    ["an infinite deadline", { ...loop, deadlineMs: Number.POSITIVE_INFINITY }, "request.deadlineMs"],
    ["a deadline of 0", { ...loop, deadlineMs: 0 }, "request.deadlineMs"],
    ["an unknown toolChoice", { ...loop, toolChoice: "required" }, "request.toolChoice must be auto, any, or none"],
  ])("names the refused field for %s", async (_name, request, problem) => {
    const { metered, calls } = meteredWithSpy();
    const answer = "tools" in request || problem.startsWith("request.tools")
      ? await metered.sendWithTools(request as SendWithToolsRequest<unknown>, fakeCtx)
      : await metered.sendStructured(request as LlmRequest<unknown>);
    expectRejectedBeforeEgress(answer, calls);
    expect(answer).toMatchObject({ error: { message: expect.stringContaining(problem) } });
  });

  it("accepts the smallest maxIterations and deadline, and an AbortSignal", async () => {
    const { metered, calls } = meteredWithSpy();
    const signal = new AbortController().signal;
    expect((await metered.sendStructured({ ...structured, signal })).ok).toBe(true);
    expect((await metered.sendWithTools({ ...loop, maxIterations: 1, deadlineMs: 0.5 }, fakeCtx)).ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("accepts a well-formed thinking budget and rejects every malformed one", async () => {
    const accepted = meteredWithSpy();
    expect((await accepted.metered.sendStructured({
      ...structuredReq(nodeA),
      thinking: { type: "enabled", budgetTokens: 1024 },
    } as LlmRequest<unknown>)).ok).toBe(true);
    expect(accepted.calls).toHaveLength(1);

    for (const thinking of [
      { type: "enabled" },
      { type: "enabled", budgetTokens: 0 },
      { type: "enabled", budgetTokens: -1 },
      { type: "enabled", budgetTokens: 1.5 },
      { type: "disabled", budgetTokens: 10 },
      { type: "enabled", budgetTokens: 10, extra: true },
      "enabled",
    ]) {
      const { metered, calls } = meteredWithSpy();
      expectRejectedBeforeEgress(
        await metered.sendStructured({ ...structuredReq(nodeA), thinking } as LlmRequest<unknown>),
        calls,
      );
    }
  });

  it("gates the conversation cache kind to sendWithTools only", async () => {
    // A conversation cache is meaningful only across a tool loop's turns. If
    // `sendStructured` accepted it, a single-shot call would key its cache on a
    // conversation that does not exist — a silent cross-request cache hazard.
    const conversation = { kind: "conversation", ttl: "1h" } as const;

    const structured = meteredWithSpy();
    expectRejectedBeforeEgress(
      await structured.metered.sendStructured({
        ...structuredReq(nodeA),
        cache: conversation,
      } as unknown as LlmRequest<unknown>),
      structured.calls,
    );

    const tools = meteredWithSpy();
    expect((await tools.metered.sendWithTools({
      ...toolsReq(nodeA),
      cache: conversation,
    } as unknown as SendWithToolsRequest<unknown>, fakeCtx)).ok).toBe(true);
    expect(tools.calls).toHaveLength(1);
  });

  it("accepts the cache policies both operations share", async () => {
    for (const cache of [
      { kind: "none" },
      { kind: "static-prefix", ttl: "5m" },
      { kind: "static-prefix", ttl: "1h" },
    ] as const) {
      const { metered, calls } = meteredWithSpy();
      expect((await metered.sendStructured({
        ...structuredReq(nodeA),
        cache,
      } as unknown as LlmRequest<unknown>)).ok).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });

  it("rejects malformed cache policies before egress", async () => {
    for (const cache of [
      { kind: "static-prefix" },
      { kind: "static-prefix", ttl: "10m" },
      { kind: "none", ttl: "5m" },
      { kind: "unknown", ttl: "5m" },
      { kind: "static-prefix", ttl: "5m", extra: 1 },
    ]) {
      const { metered, calls } = meteredWithSpy();
      expectRejectedBeforeEgress(
        await metered.sendStructured({ ...structuredReq(nodeA), cache } as unknown as LlmRequest<unknown>),
        calls,
      );
    }
  });

  it("bounds temperature to the closed unit interval on sendStructured", async () => {
    for (const temperature of [0, 0.5, 1]) {
      const { metered, calls } = meteredWithSpy();
      expect((await metered.sendStructured({
        ...structuredReq(nodeA), temperature,
      } as LlmRequest<unknown>)).ok).toBe(true);
      expect(calls).toHaveLength(1);
    }

    for (const temperature of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
      const { metered, calls } = meteredWithSpy();
      expectRejectedBeforeEgress(
        await metered.sendStructured({
          ...structuredReq(nodeA), temperature,
        } as unknown as LlmRequest<unknown>),
        calls,
      );
    }
  });

  it("accepts an object or null tracer and rejects any other shape", async () => {
    for (const tracer of [null, { withSpan: async (_n: string, _t: string, fn: () => unknown) => fn() }]) {
      const { metered, calls } = meteredWithSpy();
      expect((await metered.sendStructured({
        ...structuredReq(nodeA), tracer,
      } as unknown as LlmRequest<unknown>)).ok).toBe(true);
      expect(calls).toHaveLength(1);
    }

    for (const tracer of ["tracer", 7, true]) {
      const { metered, calls } = meteredWithSpy();
      expectRejectedBeforeEgress(
        await metered.sendStructured({
          ...structuredReq(nodeA), tracer,
        } as unknown as LlmRequest<unknown>),
        calls,
      );
    }
  });

  it("bounds the tool loop's maxIterations, deadlineMs, and toolChoice", async () => {
    const accepted = meteredWithSpy();
    expect((await accepted.metered.sendWithTools({
      ...toolsReq(nodeA),
      maxIterations: 3,
      deadlineMs: 1_000,
      toolChoice: "auto",
    } as unknown as SendWithToolsRequest<unknown>, fakeCtx)).ok).toBe(true);
    expect(accepted.calls).toHaveLength(1);

    for (const overrides of [
      { maxIterations: 0 },
      { maxIterations: -1 },
      { maxIterations: 1.5 },
      { maxIterations: "3" },
      { deadlineMs: 0 },
      { deadlineMs: -1 },
      { deadlineMs: Number.POSITIVE_INFINITY },
      { deadlineMs: "1000" },
      { toolChoice: "required" },
      { toolChoice: 1 },
    ]) {
      const { metered, calls } = meteredWithSpy();
      expectRejectedBeforeEgress(
        await metered.sendWithTools({
          ...toolsReq(nodeA), ...overrides,
        } as unknown as SendWithToolsRequest<unknown>, fakeCtx),
        calls,
      );
    }

    for (const toolChoice of ["auto", "any", "none"] as const) {
      const { metered, calls } = meteredWithSpy();
      expect((await metered.sendWithTools({
        ...toolsReq(nodeA), toolChoice,
      } as unknown as SendWithToolsRequest<unknown>, fakeCtx)).ok).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });

  it("rejects an invalid nodeId before egress on both operations", async () => {
    // `nodeId` is the attribution key every spend record is filed under: an
    // unparseable one would either mis-file the spend or crash the ledger write
    // after the provider had already been paid.
    for (const nodeId of ["", "   ", "has spaces", "a".repeat(1024)]) {
      const structured = meteredWithSpy();
      expectRejectedBeforeEgress(
        await structured.metered.sendStructured({
          ...structuredReq(nodeA), nodeId,
        } as unknown as LlmRequest<unknown>),
        structured.calls,
      );

      const tools = meteredWithSpy();
      expectRejectedBeforeEgress(
        await tools.metered.sendWithTools({
          ...toolsReq(nodeA), nodeId,
        } as unknown as SendWithToolsRequest<unknown>, fakeCtx),
        tools.calls,
      );
    }
  });

  it("rejects a non-object signal before egress", async () => {
    const { metered, calls } = meteredWithSpy();
    expectRejectedBeforeEgress(
      await metered.sendStructured({
        ...structuredReq(nodeA), signal: "abort",
      } as unknown as LlmRequest<unknown>),
      calls,
    );
  });
});

describe("createMeteredLlm — provider", () => {
  it("keeps the inner client's provider visible, and adds none when the inner client has none", () => {
    const { logger } = collectLogs();
    const inner = {
      provider: "azure.ai.openai",
      sendStructured: async () => { throw new Error("not called"); },
      sendWithTools: async () => { throw new Error("not called"); },
    } as unknown as LlmClient;
    expect(createMeteredLlm(inner, { logger }).provider).toBe("azure.ai.openai");

    const anonymous = { sendStructured: inner.sendStructured, sendWithTools: inner.sendWithTools } as LlmClient;
    expect("provider" in createMeteredLlm(anonymous, { logger })).toBe(false);
  });
});
