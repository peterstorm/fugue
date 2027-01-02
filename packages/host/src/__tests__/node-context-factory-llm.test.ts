/**
 * Unit tests for node-context-factory.ts — client wiring, the shared metered
 * LLM authority, and spend durability across park/resume slices.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ok,
  err,
  dagId,
  tokensOnly,
  NO_SPEND,
  observedOf,
  usdToMicros,
  createHttpCapability,
} from "@fuguejs/framework";
import type {
  Result,
  LlmClient,
  LlmResponse,
  NodeContext,
  FrameworkError,
} from "@fuguejs/framework";
import type {
  RedisPort,
  RedisSpendAppend,
  LogPort,
  SharedInfra,
  SpendLedgerPort,
  RedisSpendRetention,
} from "../ports.js";
import type { RegisteredDag } from "../domain/registry.js";
import { createInMemorySpendLedger } from "../adapters/spend-ledger-memory.js";
import {
  createNodeContextForDag,
  type CreateNodeContextOptions,
} from "../adapters/node-context-factory.js";
import { createFileSpendLedger } from "../adapters/spend-ledger-file.js";
import { applyRedisSpendAppend } from "./fixtures/redis-spend-fake.js";
import { collectLogs } from "../adapters/__tests__/fixtures/log-capture.js";
import {
  baseSharedInfra,
  createMockRedis,
  createTestContext,
  fakeLlm,
  makeDag,
  memoryLedgerMetadata,
  pricedReq,
  structuredReq,
  testDagId,
  testNodeId,
  testRunId,
  testTenant,
  type AugmentedLlmClient,
} from "./_node-context-fixtures.js";

describe("createNodeContextForDag — static client wiring (SC-005)", () => {
  // Regression proof for the base-context wiring: the boot-scoped static client
  // must be reachable on the NodeContext BYTE-IDENTICAL to what `extractClients`
  // produces — the SAME reference, not a copy. Per-node minting layers OVER this
  // base; the static client itself is never copied (FR-203 / SC-005).
  it("exposes the exact same capability client reference the handle wired in (byte-identical)", async () => {
    const httpHandle = createHttpCapability();
    const shared = baseSharedInfra([httpHandle]);

    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag(),
      testRunId,
      new AbortController().signal,
    );

    // `extractClients([httpHandle]).http === httpHandle.client` — the factory
    // wires that exact reference onto the base NodeContext unchanged.
    expect(ctx.http).toBe(httpHandle.client);
  });
});

// ── Metered-LLM wiring (review gap: factory wraps shared.llm + threads budget) ─

describe("createNodeContextForDag — metered LLM wiring (FR-001/FR-101..106)", () => {
  /** A fake inner LlmClient reporting fixed usage per call — call-recording, no mocks. */
  const sharedWithLlm = (llm: LlmClient): SharedInfra => ({ ...baseSharedInfra(), llm });

  const contextFor = async (llm: LlmClient, dag: RegisteredDag) => {
    const { ctx } = await createTestContext({ shared: sharedWithLlm(llm), dag });
    if (ctx.llm === null) throw new Error("expected wired llm");
    return { ...ctx, llm: ctx.llm };
  };


  it("wraps the shared LLM client — ctx.llm is the metered decorator, NOT the shared reference", async () => {
    const { llm } = fakeLlm(10, 5);
    const shared = sharedWithLlm(llm);

    const { ctx } = await createTestContext({ shared });

    // If the factory ever stops wrapping (handing the shared client through
    // unmetered), this reference check is the loudest possible regression guard.
    expect(ctx.llm).not.toBe(shared.llm);
    expect(ctx.llm).not.toBeNull();
  });

  it("threads dag.config.llmBudgetTokens into the decorator: a tiny budget refuses the SECOND call with llm-budget-exceeded", async () => {
    const { llm, calls } = fakeLlm(10, 5); // 15 tokens/call
    const shared = sharedWithLlm(llm);
    const dag = makeDag({ llmBudgetTokens: 1 }); // budget 1: call 1 is the single overshoot

    const { ctx } = await createTestContext({ shared, dag });
    if (ctx.llm === null) throw new Error("expected wired llm");

    const r1 = await ctx.llm.sendStructured(structuredReq()); // 0 < 1 → allowed, settles 15
    const r2 = await ctx.llm.sendStructured(structuredReq()); // 15 >= 1 → refused pre-call

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.kind).toBe("llm-budget-exceeded");
      if (r2.error.kind === "llm-budget-exceeded") {
        expect(r2.error.cause.ceiling).toEqual({ kind: "tokens", limit: 1 }); // the dag.config value
        expect(r2.error.cause.basis).toBe("settled");
        expect(observedOf(r2.error.cause)).toBe(15); // settled tokens from call 1
        expect(r2.error.runId).toBe(testRunId);
      }
    }
    // The refused call never reached the inner client (no network round trip).
    expect(calls.length).toBe(1);
  });

  it("threads dag.config.llmBudget.usd into the decorator: a dollar ceiling refuses on COST", async () => {
    // The legacy `llmBudgetTokens` scalar is covered above. This is the axis F3
    // actually added, and the seam it crosses is the one nothing else pins:
    // `ceilingsOf` is unit-tested and `createMeteredLlm` is unit-tested with
    // hand-built ceilings, but only this proves that what an operator writes in
    // `fugue.yaml` is what the decorator ends up enforcing.
    //
    // 400k prompt tokens on gpt-4o = $1.00. Budget $1.50: call 1 settles at
    // $1.00, call 2 is the single overshoot at $2.00, call 3 is refused.
    const { llm, calls } = fakeLlm(400_000, 0);
    const ctx = await contextFor(llm, makeDag({ llmBudget: { usd: 1.5 } }));

    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    const refused = await ctx.llm.sendStructured(pricedReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.ceiling.kind).toBe("usd");
      expect(refused.error.cause.ceiling.limit).toBe(usdToMicros(1.5));
      expect(observedOf(refused.error.cause)).toBe(usdToMicros(2));
    } else {
      throw new Error("expected a usd budget refusal");
    }
    expect(calls.length).toBe(2); // the refused call never reached the client
  });

  it("threads dag.config.llmBudget.calls: a call ceiling refuses on ROUND TRIPS, not size", async () => {
    // The cheap circuit-breaker axis. Two tiny calls trip it where neither a
    // token nor a dollar ceiling would notice.
    const { llm, calls } = fakeLlm(1, 1);
    const ctx = await contextFor(llm, makeDag({ llmBudget: { calls: 2 } }));

    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    expect((await ctx.llm.sendStructured(pricedReq())).ok).toBe(true);
    const refused = await ctx.llm.sendStructured(pricedReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.ceiling.kind).toBe("calls");
    } else {
      throw new Error("expected a calls budget refusal");
    }
    expect(calls.length).toBe(2);
  });

  it("takes the TIGHTER limit when both the legacy scalar and the block declare tokens", async () => {
    // `ceilings()` collapses duplicate axes to their minimum, so the two
    // spellings compose rather than one winning by declaration order. Pinned
    // through the factory because that is where both reach the same value.
    const { llm, calls } = fakeLlm(10, 5); // 15 tokens/call
    const shared = sharedWithLlm(llm);
    const dag = makeDag({ llmBudgetTokens: 100_000, llmBudget: { tokens: 1 } });

    const { ctx } = await createTestContext({ shared, dag });
    if (ctx.llm === null) throw new Error("expected wired llm");

    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true); // the overshoot
    const refused = await ctx.llm.sendStructured(structuredReq());
    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.ceiling).toEqual({ kind: "tokens", limit: 1 });
    } else {
      throw new Error("expected a tokens budget refusal");
    }
    expect(calls.length).toBe(1);
  });

  it("with llmBudgetTokens unset, the decorator meters but never refuses (FR-106) — budget comes ONLY from dag.config", async () => {
    const { llm, calls } = fakeLlm(1_000_000, 0);
    const shared = sharedWithLlm(llm);

    const { ctx } = await createTestContext({ shared });
    if (ctx.llm === null) throw new Error("expected wired llm");

    for (let i = 0; i < 3; i++) {
      expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    }
    expect(calls.length).toBe(3); // all delegated — no budget, no refusal
  });
});

describe("createNodeContextForDag — one authority across main/judge/custom LLM clients", () => {
  it("accumulates every marked client into one budget view and one ceiling", async () => {
    const main = fakeLlm(10, 5);
    const judge = fakeLlm(10, 5);
    const critic = fakeLlm(10, 5);
    const captured = collectLogs();
    const shared: SharedInfra = {
      ...baseSharedInfra([
        {
          name: "judgeLlm",
          client: judge.llm,
          clientKind: "llm",
          pricingModel: { kind: "request" },
        },
        {
          name: "criticLlm",
          client: critic.llm,
          clientKind: "llm",
          pricingModel: { kind: "request" },
        },
      ]),
      llm: main.llm,
      logger: captured.logger,
    };
    const { ctx } = await createNodeContextForDag(
      shared,
      makeDag({ llmBudgetTokens: 45 }),
      testRunId,
      new AbortController().signal,
    );
    if (ctx.llm === null || ctx.judgeLlm === null || ctx.budget === null) {
      throw new Error("expected all built-in clients");
    }
    const criticClient = (ctx as NodeContext & { readonly criticLlm: LlmClient }).criticLlm;

    expect(ctx.judgeLlm).not.toBe(judge.llm);
    expect(criticClient).not.toBe(critic.llm);
    expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
    expect((await ctx.judgeLlm.sendStructured(structuredReq())).ok).toBe(true);
    expect((await criticClient.sendStructured(structuredReq())).ok).toBe(true);
    expect(ctx.budget.spent().tokens).toBe(45);
    expect(ctx.budget.remaining()).toEqual({
      kind: "budgeted",
      basis: "projected",
      headroom: [{
        kind: "available",
        unit: "tokens",
        ceiling: { kind: "tokens", limit: 45 },
        amount: 0,
      }],
    });

    const refused = await ctx.llm.sendStructured(structuredReq());
    expect(refused.ok).toBe(false);
    expect(main.calls).toHaveLength(1);
    expect(judge.calls).toHaveLength(1);
    expect(critic.calls).toHaveLength(1);
    expect(
      captured.logs
        .filter((line) => line.msg === "llm.metered")
        .map((line) => line.data?.clientKey),
    ).toEqual(["llm", "judgeLlm", "criticLlm"]);
  });

  it("interprets an augmented alias through the metered surface and enforces the shared gate", async () => {
    let providerCalls = 0;
    let bootAliasCalls = 0;
    const augmented: AugmentedLlmClient = {
      sendStructured: async <O>(): Promise<Result<LlmResponse<O>, FrameworkError>> => {
        providerCalls += 1;
        return ok({ output: {} as O, ...tokensOnly(3, 2), rawText: "" });
      },
      sendWithTools: async <O>(): Promise<Result<LlmResponse<O>, FrameworkError>> => {
        providerCalls += 1;
        return ok({ output: {} as O, ...tokensOnly(3, 2), rawText: "" });
      },
      // This boot-scoped self-call is exactly what a transparent target-bound
      // Proxy failed to intercept. The run facade below must not expose it.
      sendAlias(req) {
        bootAliasCalls += 1;
        return this.sendStructured(req);
      },
    };
    const shared = baseSharedInfra([{
      name: "augmentedLlm",
      client: augmented,
      clientKind: "llm",
      pricingModel: { kind: "request" },
      runScopedOperations: { sendAlias: "sendStructured" },
    }]);
    const captured = collectLogs();
    const { ctx } = await createTestContext({
      shared: { ...shared, logger: captured.logger },
      dag: makeDag({ llmBudget: { tokens: 5 } }),
    });
    const runClient = (ctx as NodeContext & { readonly augmentedLlm: AugmentedLlmClient })
      .augmentedLlm;

    expect(runClient).not.toBe(augmented);
    expect((await runClient.sendAlias(structuredReq())).ok).toBe(true);
    const refused = await runClient.sendAlias(structuredReq());
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("llm-budget-exceeded");
    expect(providerCalls).toBe(1);
    expect(bootAliasCalls).toBe(0);
    expect(ctx.budget?.spent().tokens).toBe(5);
    expect(
      captured.logs.filter((line) => line.msg === "llm.metered")[0]?.data?.["clientKey"],
    ).toBe("augmentedLlm");
  });

  it("meters a broker-delivered custom LLM through the same authority and ledger", async () => {
    const brokerLlm = fakeLlm(2, 1);
    const ledger = createInMemorySpendLedger();
    const built = await createTestContext({
      shared: { ...baseSharedInfra(), spendLedger: ledger },
      dag: makeDag({ llmBudget: { calls: 1 } }),
    });
    const decorated = built.meterMintedLlm(
      "criticLlm",
      {
        clientKind: "llm",
        client: brokerLlm.llm,
        pricingModel: { kind: "request" },
        runScopedOperations: {},
      },
      testNodeId,
    );
    if (!decorated.ok) throw new Error("expected broker LLM decoration");

    expect((await decorated.value.sendStructured(structuredReq())).ok).toBe(true);
    const refused = await decorated.value.sendStructured(structuredReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe("llm-budget-exceeded");
    expect(brokerLlm.calls).toHaveLength(1);
    const stored = await ledger.read(testRunId);
    expect(stored.ok && stored.value.calls).toBe(1);
  });

  // The other half of the contract pinned in `metered-llm.test.ts`: a malformed
  // pricing model makes `createMeteredLlm` THROW, and `meterMintedLlm` must turn
  // that into a typed `validation` error so a hostile or buggy broker fails the
  // node closed instead of crashing the run.
  it("converts a malformed broker pricing model into a typed validation error", async () => {
    const brokerLlm = fakeLlm(2, 1);
    const built = await createTestContext({
      shared: baseSharedInfra(),
      dag: makeDag({ llmBudget: { calls: 1 } }),
    });

    for (const pricingModel of [
      { kind: "per-token" },
      { kind: "fixed" },
      { kind: "fixed", model: "" },
      null,
    ]) {
      const decorated = built.meterMintedLlm(
        "criticLlm",
        {
          clientKind: "llm",
          client: brokerLlm.llm,
          pricingModel: pricingModel as never,
          runScopedOperations: {},
        },
        testNodeId,
      );

      expect(decorated.ok).toBe(false);
      if (!decorated.ok) {
        expect(decorated.error.kind).toBe("validation");
        if (decorated.error.kind === "validation") {
          expect(decorated.error.nodeId).toBe(testNodeId);
          expect(decorated.error.message).toContain(
            "broker-delivered LLM capability 'criticLlm' could not be metered",
          );
        }
      }
    }
    // Refused before the provider was ever reached.
    expect(brokerLlm.calls).toHaveLength(0);
  });

  it("rehydrates a main+judge total from a fresh file ledger/context and refuses the next call", async () => {
    const root = mkdtempSync(join(tmpdir(), "fugue-context-file-ledger-"));
    try {
      const fileLedger = createFileSpendLedger(root);
      if (!fileLedger.ok) throw new Error("expected file ledger");
      const main = fakeLlm(10, 5);
      const judge = fakeLlm(10, 5);
      const shared: SharedInfra = {
        ...baseSharedInfra([{
          name: "judgeLlm",
          client: judge.llm,
          clientKind: "llm",
          pricingModel: { kind: "request" },
        }]),
        llm: main.llm,
        spendLedger: fileLedger.value,
      };
      const dag = makeDag({ llmBudgetTokens: 30 });
      const first = await createNodeContextForDag(
        shared,
        dag,
        testRunId,
        new AbortController().signal,
      );
      if (first.ctx.llm === null || first.ctx.judgeLlm === null) throw new Error("expected LLMs");
      expect((await first.ctx.llm.sendStructured(structuredReq())).ok).toBe(true);
      expect((await first.ctx.judgeLlm.sendStructured(structuredReq())).ok).toBe(true);

      const freshLedger = createFileSpendLedger(root);
      if (!freshLedger.ok) throw new Error("expected fresh file ledger");
      const resumed = await createNodeContextForDag(
        { ...shared, spendLedger: freshLedger.value },
        dag,
        testRunId,
        new AbortController().signal,
      );
      if (resumed.ctx.llm === null || resumed.ctx.budget === null) throw new Error("expected context");
      expect(resumed.ctx.budget.spent().tokens).toBe(30);
      expect((await resumed.ctx.llm.sendStructured(structuredReq())).ok).toBe(false);
      expect(main.calls).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("always injects an unbudgeted read view when no ceilings are declared", async () => {
    const main = fakeLlm(2, 1);
    const { ctx } = await createNodeContextForDag(
      { ...baseSharedInfra(), llm: main.llm },
      makeDag(),
      testRunId,
      new AbortController().signal,
    );
    if (ctx.llm === null || ctx.budget === null) throw new Error("expected metered context");
    expect(ctx.budget.remaining()).toEqual({ kind: "unbudgeted" });
    await ctx.llm.sendStructured(structuredReq());
    expect(ctx.budget.spent().tokens).toBe(3);
  });
});

// ── The run's authority stays out of the context (AS-039, CT-4) ─────────────
//
// Who a node acts as is the run-authority lifecycle's decision: its handle
// carries `originOf` the bracket's authority. The factory takes no authority,
// reads no agent client map, and its context has no slot for a user credential.

describe("createNodeContextForDag — the run's authority never enters the context (AS-039)", () => {
  it("AS-039: an unmapped DAG builds its context: nothing at context build consults the agent client map", async () => {
    const unmapped = { ...makeDag(), id: dagId("unmapped-dag") };
    const built = await createTestContext({ dag: unmapped });
    expect(built.ctx.dagId).toBe(dagId("unmapped-dag"));
  });

  it("the run context is exactly the base context, the LLM meter and the spend renewal: no authority, no origin and no slot for a user credential", async () => {
    const context = await createTestContext();
    expect(Object.keys(context).sort()).toEqual(["ctx", "meterMintedLlm", "retainSpend"]);
  });

  it("the factory's options are tenant and retention: no agent client map, no minting flag, no subject-token sink", () => {
    // `Required<…>` makes the compiler list every option: a re-added field
    // fails to typecheck here until the literal names it.
    const options: Required<CreateNodeContextOptions> = {
      routedTenant: testTenant,
      resumableRunTtlSec: 1,
    };
    expect(Object.keys(options).sort()).toEqual(["resumableRunTtlSec", "routedTenant"]);
  });
});

// ── Durability across execution slices (FR-B-006 / FR-B-007) ────────────────
//
// The hole this closes: `createNodeContextForDag` is called ONCE PER EXECUTION
// SLICE by the HITL run executor, and the meter it builds starts empty. Before
// the ledger, a run that parked for a human decision and resumed came back with
// its budget refilled — five parks, six budgets.
//
// Every case below drives the REAL factory twice against ONE ledger, which is
// exactly the shape of a park/resume. The first of them fails on a build
// without the ledger.
describe("createNodeContextForDag — spend survives a park/resume (FR-B-006)", () => {
  const sharedWith = (llm: LlmClient, ledger: SpendLedgerPort): SharedInfra => ({
    ...baseSharedInfra(),
    llm,
    spendLedger: ledger,
  });

  const ledgerFailureFixture = (behavior: {
    readonly read?: SpendLedgerPort["read"];
    readonly add?: SpendLedgerPort["add"];
  }): SpendLedgerPort => ({
    metadata: memoryLedgerMetadata,
    read: behavior.read ?? (async () => ok(NO_SPEND)),
    add: behavior.add ?? (async () => ok(undefined)),
  });

  const sliceFor = async (shared: SharedInfra, dag: RegisteredDag) => {
    const { ctx } = await createNodeContextForDag(
      shared, dag, testRunId, new AbortController().signal,
    );
    if (ctx.llm === null) throw new Error("expected wired llm");
    return ctx.llm;
  };

  it("does NOT refill the budget when a run resumes in a new slice", async () => {
    // 15 tokens/call, budget 40. Slice 1 admits three calls (0, 15, 30) and the
    // third settles at 45. Slice 2 must start from 45 — already over — and
    // refuse immediately. Without the ledger it would start from 0 and admit
    // three more.
    const ledger = createInMemorySpendLedger();
    const { llm, calls } = fakeLlm(10, 5);
    const shared = sharedWith(llm, ledger);
    const dag = makeDag({ llmBudget: { tokens: 40 } });

    const first = await sliceFor(shared, dag);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true); // the overshoot
    expect((await first.sendStructured(structuredReq())).ok).toBe(false);
    expect(calls.length).toBe(3);

    // ── the run parks here, and resumes into a FRESH NodeContext ──
    const second = await sliceFor(shared, dag);
    const refused = await second.sendStructured(structuredReq());

    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(refused.error.cause.basis).toBe("settled");
      expect(observedOf(refused.error.cause)).toBe(45); // carried across the slice
    } else {
      throw new Error("expected the resumed slice to refuse");
    }
    expect(calls.length).toBe(3); // the resumed slice reached the provider zero times
  });

  it("carries a partly-spent budget across a resume without refusing early", async () => {
    // The other direction: durability must not make a resumed slice refuse a
    // run that still has headroom.
    const ledger = createInMemorySpendLedger();
    const { llm, calls } = fakeLlm(10, 5);
    const shared = sharedWith(llm, ledger);
    const dag = makeDag({ llmBudget: { tokens: 1000 } });

    const first = await sliceFor(shared, dag);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);

    const second = await sliceFor(shared, dag);
    expect((await second.sendStructured(structuredReq())).ok).toBe(true);
    expect(calls.length).toBe(2);

    const carried = await ledger.read(testRunId);
    expect(carried.ok).toBe(true);
    if (!carried.ok) return;
    expect(carried.value.tokens).toBe(30); // both slices, one ledger
    expect(carried.value.calls).toBe(2);
  });

  it("records a FAILED call's burned tokens durably too", async () => {
    // Otherwise a crash-looping run could bypass its budget by never settling
    // a successful call.
    const ledger = createInMemorySpendLedger();
    const failing: LlmClient = {
      sendStructured: async () =>
        err({ kind: "node-crash", nodeId: testNodeId, message: "boom", retriability: "non-retriable", usage: tokensOnly(600, 0) }),
      sendWithTools: async () =>
        err({ kind: "node-crash", nodeId: testNodeId, message: "boom", retriability: "non-retriable", usage: tokensOnly(600, 0) }),
    } as unknown as LlmClient;
    const shared = sharedWith(failing, ledger);

    const first = await sliceFor(shared, makeDag({ llmBudget: { tokens: 500 } }));
    expect((await first.sendStructured(structuredReq())).ok).toBe(false);

    const carried = await ledger.read(testRunId);
    expect(carried.ok).toBe(true);
    if (!carried.ok) return;
    expect(carried.value.tokens).toBe(600);
  });

  it("REFUSES the slice when a BUDGETED run's ledger cannot be read (FR-B-007)", async () => {
    // An unreadable ledger is indistinguishable from a spent one. Assuming zero
    // would be the refill bug, deliberately reintroduced.
    const broken = ledgerFailureFixture({
      read: async () => err({ kind: "redis-unavailable", operation: "spend-ledger read" }),
    });
    const { llm } = fakeLlm(10, 5);
    const shared = sharedWith(llm, broken);

    await expect(
      sliceFor(shared, makeDag({ llmBudget: { tokens: 1000 } })),
    ).rejects.toThrow(/could not be read/);
  });

  it("REFUSES a BUDGETED slice when the ledger rejects across its Result boundary", async () => {
    const rejecting = ledgerFailureFixture({
      read: async () => { throw new Error("ledger transport rejected"); },
    });
    const { llm } = fakeLlm(10, 5);

    await expect(
      sliceFor(sharedWith(llm, rejecting), makeDag({ llmBudget: { tokens: 1000 } })),
    ).rejects.toThrow(/SpendLedgerPort\.read threw.*ledger transport rejected/);
  });

  it("refuses forged negative hydrated spend before budget arithmetic", async () => {
    const forged = ledgerFailureFixture({
      read: async () => ok({
        usage: "known",
        tokens: -100,
        calls: -1,
        usd: { kind: "priced", micros: -50 },
      } as never),
    });
    const { llm } = fakeLlm(10, 5);

    await expect(
      sliceFor(sharedWith(llm, forged), makeDag({ llmBudget: { tokens: 1000 } })),
    ).rejects.toThrow(/returned invalid Spend.*non-negative safe integer/);
  });

  it("RUNS an UNBUDGETED run whose ledger cannot be read", async () => {
    // There is no ceiling to protect, so failing the slice would turn a
    // metering outage into an availability outage. Metering degrades; the run
    // proceeds.
    const broken = ledgerFailureFixture({
      read: async () => err({ kind: "redis-unavailable", operation: "spend-ledger read" }),
    });
    const { llm, calls } = fakeLlm(10, 5);
    const captured = collectLogs();
    const shared = { ...sharedWith(llm, broken), logger: captured.logger };

    const slice = await sliceFor(shared, makeDag());
    expect((await slice.sendStructured(structuredReq())).ok).toBe(true);

    // Degrading is not the same as staying quiet. This is the fail-OPEN branch
    // of FR-B-007, and it was the last diagnostic in this feature that nothing
    // asserted — a future refactor could have dropped it silently.
    const warned = captured.logs.find((l) => l.msg.includes("Spend ledger unreadable"));
    expect(warned).toBeDefined();
    expect(warned?.level).toBe("warn");
    expect(warned?.data?.["runId"]).toBe(testRunId as string);
    expect(String(warned?.data?.["error"] ?? "")).toContain("spend-ledger read");
    expect(calls.length).toBe(1);
  });

  it("RUNS an UNBUDGETED slice when the ledger rejects and reports metering-from-zero", async () => {
    const rejecting = ledgerFailureFixture({
      read: async () => { throw new Error("ledger transport rejected"); },
    });
    const { llm, calls } = fakeLlm(10, 5);
    const captured = collectLogs();
    const shared = { ...sharedWith(llm, rejecting), logger: captured.logger };

    const slice = await sliceFor(shared, makeDag());
    expect((await slice.sendStructured(structuredReq())).ok).toBe(true);
    expect(calls).toHaveLength(1);

    const warned = captured.logs.find((line) => line.msg.includes("Spend ledger unreadable"));
    expect(warned?.level).toBe("warn");
    expect(String(warned?.data?.["error"] ?? "")).toContain("SpendLedgerPort.read threw");
    expect(String(warned?.data?.["error"] ?? "")).toContain("ledger transport rejected");
  });

  it("fails a budgeted call non-retriably when the ledger append is not acknowledged", async () => {
    // Provider spend happened, but a resumable budget cannot continue from a
    // stale durable total. The slice stops without retrying the additive write.
    const writeOnlyFailure = ledgerFailureFixture({
      add: async () => err({ kind: "redis-unavailable", operation: "spend-ledger add" }),
    });
    const { llm, calls } = fakeLlm(10, 5);
    const shared = sharedWith(llm, writeOnlyFailure);

    const slice = await sliceFor(shared, makeDag({ llmBudget: { tokens: 1000 } }));
    const result = await slice.sendStructured(structuredReq());
    expect(result.ok).toBe(false);
    if (result.ok || result.error.kind !== "node-crash") throw new Error("expected node-crash");
    expect(result.error.retriability).toBe("non-retriable");
    expect(calls.length).toBe(1);
  });
});

// ── Spend-ledger backend authority and fallback invariants ──────────────────
//
// An explicitly injected authoritative ledger is never displaced. Stock memory
// wiring selects Redis when its complete append surface is available; otherwise
// it remains an honest process-local fallback and emits the durability loss.
describe("createNodeContextForDag — which spend ledger a run actually gets", () => {
  /**
   * A `RedisPort` that CAN back the ledger. The default `createMockRedis`
   * deliberately cannot, so the two fixtures together cover both branches.
   */
  const capableRedis = () => {
    const hashes = new Map<string, Map<string, string>>();
    const seen: string[] = [];
    const appendTtls: number[] = [];
    const retentions: RedisSpendRetention[] = [];
    const { redis: base } = createMockRedis();
    const redis = {
      ...base,
      hGetAll: async (key: string) => ok(Object.fromEntries(hashes.get(key) ?? new Map())),
      retainSpend: async (retention: RedisSpendRetention) => {
        retentions.push(retention);
        return ok(undefined);
      },
      appendSpend: async (append: RedisSpendAppend) => {
        seen.push(append.key);
        appendTtls.push(append.ttlSec);
        applyRedisSpendAppend(hashes, append);
        return ok(undefined);
      },
    } as unknown as RedisPort;
    return { redis, hashes, seen, appendTtls, retentions };
  };

  const sharedWithRedis = (llm: LlmClient, redis: RedisPort, logger: LogPort): SharedInfra => ({
    ...baseSharedInfra(),
    llm,
    redis,
    logger,
  });

  /** The TTL each spend write asks for: one LLM call, then one renewal. */
  const ttlsAfterCallAndRenewal = async (checkpointTtlMs: number, options?: CreateNodeContextOptions) => {
    const capable = capableRedis();
    const { ctx, retainSpend } = await createNodeContextForDag(
      sharedWithRedis(fakeLlm(10, 5).llm, capable.redis, collectLogs().logger),
      makeDag({ checkpointTtlMs }),
      testRunId,
      new AbortController().signal,
      options,
    );
    expect((await ctx.llm?.sendStructured(structuredReq()))?.ok).toBe(true);
    await retainSpend();
    const [renewed] = capable.retentions;
    expect(capable.retentions).toHaveLength(1);
    expect(renewed?.key).toBe(`fugue:${testTenant}:${testDagId}:${testRunId}:$spend`);
    return { appended: capable.appendTtls, renewed: renewed?.ttlSec };
  };

  it("DOWNGRADES loudly when the Redis adapter cannot back the ledger", async () => {
    // A durability downgrade is observable through exactly one asserted error log.
    const { llm } = fakeLlm(10, 5);
    const captured = collectLogs();
    // `hGetAll` is stripped DELIBERATELY. The shared fake grew it when the
    // checkpointer capability landed, and this test is about the downgrade
    // message naming every primitive the ledger needs — so the port must be
    // missing them by construction here, not by whatever the shared fake
    // happens to omit this month.
    const { hGetAll: _noHash, ...ledgerIncapable } = createMockRedis().redis;
    const shared = sharedWithRedis(llm, ledgerIncapable, captured.logger);

    await createNodeContextForDag(
      shared, makeDag(), testRunId, new AbortController().signal,
    );

    const line = captured.logs.find((l) => l.msg.includes("Spend ledger is NOT durable"));
    expect(line).toBeDefined();
    expect(line?.level).toBe("error");
    const reason = String(line?.data?.["reason"] ?? "");
    for (const primitive of [
      "hGetAll",
      "appendSpend",
      "retainSpend",
    ]) {
      expect(reason).toContain(primitive);
    }
    expect(String(line?.data?.["consequence"] ?? "")).toContain("restart");
    expect(line?.data?.["dagId"]).toBe(testDagId as string);
  });

  it("keeps an explicitly injected file ledger authoritative even when Redis is capable", async () => {
    const root = mkdtempSync(join(tmpdir(), "fugue-authoritative-file-ledger-"));
    try {
      const fileLedger = createFileSpendLedger(root);
      if (!fileLedger.ok) throw new Error("expected file ledger");
      const { llm } = fakeLlm(10, 5);
      const captured = collectLogs();
      const capable = capableRedis();
      const shared: SharedInfra = {
        ...sharedWithRedis(llm, capable.redis, captured.logger),
        spendLedger: fileLedger.value,
      };

      const { ctx } = await createNodeContextForDag(
        shared, makeDag(), testRunId, new AbortController().signal,
      );
      if (ctx.llm === null) throw new Error("expected wired llm");
      expect((await ctx.llm.sendStructured(structuredReq())).ok).toBe(true);

      expect(capable.seen).toHaveLength(0);
      expect(captured.logs.some((line) => line.msg.includes("NOT durable"))).toBe(false);
      const recorded = await fileLedger.value.read(testRunId);
      expect(recorded.ok).toBe(true);
      if (recorded.ok) expect(recorded.value.tokens).toBe(15);
      expect(fileLedger.value.metadata).toEqual({
        role: "authoritative",
        backend: "file",
        durability: "restart",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the REDIS-backed ledger when the adapter offers the primitives", async () => {
    // The `ok` branch, previously reached by no test anywhere. Asserting the
    // spend lands in Redis also proves the tenant/dag namespace was threaded
    // correctly into `createRedisSpendLedger` — a swapped argument there would
    // be invisible to every other test in this file.
    const { llm } = fakeLlm(10, 5);
    const captured = collectLogs();
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, captured.logger);

    const { ctx } = await createNodeContextForDag(
      shared, makeDag(), testRunId, new AbortController().signal,
    );
    if (ctx.llm === null) throw new Error("expected wired llm");
    await ctx.llm.sendStructured(structuredReq());

    expect(captured.logs.some((l) => l.msg.includes("NOT durable"))).toBe(false);
    // The spend reached REDIS, not the SharedInfra fallback.
    expect(capable.seen.length).toBeGreaterThan(0);
    for (const key of capable.seen) {
      expect(key.startsWith("fugue:eng:test-dag:")).toBe(true);
      expect(key.endsWith("$spend")).toBe(true);
    }
    // And NOT the fallback: an in-memory ledger's `read` never errs, so
    // asserting `.ok` here would have been vacuous. What distinguishes the two
    // backends is the VALUE — the fallback must still hold NO_SPEND, because
    // every append went to Redis.
    const fallback = await shared.spendLedger.read(testRunId);
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.value).toEqual(NO_SPEND);
  });

  it("retains spend for the resumable run TTL when it exceeds checkpoint TTL", async () => {
    expect(await ttlsAfterCallAndRenewal(9_000, { resumableRunTtlSec: 60 })).toEqual({ appended: [60], renewed: 60 });
  });

  // The retention floor is `max(checkpointTtlSec, resumableRunTtlSec ?? checkpointTtlSec)`.
  // The case above pins the direction where the resumable TTL wins. These two pin
  // the FLOOR itself: drop the `Math.max` and a resumed run's spend record can
  // expire before the checkpoint that resumes it, silently restarting budget
  // accounting from zero.
  it("floors spend retention at the checkpoint TTL when it exceeds the resumable run TTL", async () => {
    expect(await ttlsAfterCallAndRenewal(90_000, { resumableRunTtlSec: 30 })).toEqual({ appended: [90], renewed: 90 });
  });

  it("retains spend for the checkpoint TTL when no resumable run TTL is configured", async () => {
    // resumableRunTtlSec omitted entirely — the `?? checkpointTtlSec` arm.
    expect(await ttlsAfterCallAndRenewal(45_000)).toEqual({ appended: [45], renewed: 45 });
  });

  it("hydrates a resumed slice from the REDIS ledger, not from zero", async () => {
    // The park/resume guarantee, over the durable backend rather than the
    // in-process stand-in the other durability tests use.
    const { llm, calls } = fakeLlm(10, 5); // 15 tokens/call
    const capable = capableRedis();
    const shared = sharedWithRedis(llm, capable.redis, collectLogs().logger);
    const dag = makeDag({ llmBudget: { tokens: 40 } });

    const slice = async () => {
      const { ctx } = await createNodeContextForDag(
        shared, dag, testRunId, new AbortController().signal,
      );
      if (ctx.llm === null) throw new Error("expected wired llm");
      return ctx.llm;
    };

    const first = await slice();
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true);
    expect((await first.sendStructured(structuredReq())).ok).toBe(true); // 45, the overshoot
    expect(calls.length).toBe(3);

    const second = await slice();
    const refused = await second.sendStructured(structuredReq());
    expect(refused.ok).toBe(false);
    if (!refused.ok && refused.error.kind === "llm-budget-exceeded") {
      expect(observedOf(refused.error.cause)).toBe(45);
    } else {
      throw new Error("expected the resumed slice to refuse from Redis-held spend");
    }
    expect(calls.length).toBe(3);
  });

  // ── A failed renewal ──────────────────────────────────────────────────────
  // The same policy as an unreadable ledger: a budgeted run may not go on to a
  // checkpoint that can outlive its spend; an unbudgeted one only loses metering.

  const failures: ReadonlyArray<readonly [string, NonNullable<RedisPort["retainSpend"]>]> = [
    ["an Err", async () => err({ kind: "redis-unavailable", operation: "EXPIRE secret-key" })],
    ["a throw", async () => { throw new Error("connection reset: secret-key"); }],
  ];

  const contextFailingWith = async (retainSpend: NonNullable<RedisPort["retainSpend"]>, config?: Partial<RegisteredDag["config"]>) => {
    const { logger, logs } = collectLogs();
    const created = await createNodeContextForDag(
      sharedWithRedis(fakeLlm(10, 5).llm, { ...capableRedis().redis, retainSpend }, logger),
      makeDag(config), testRunId, new AbortController().signal, { resumableRunTtlSec: 60 },
    );
    return { ...created, logs };
  };

  it.each(failures)("%s from the renewal is a typed failure for a budgeted run", async (_label, retainSpend) => {
    const { retainSpend: renew, logs } = await contextFailingWith(retainSpend, { llmBudget: { tokens: 1000 } });
    expect((await renew()).ok).toBe(false);
    const logged = logs.find((line) => line.msg === "Spend retention failed");
    expect(logged?.level).toBe("error");
    expect(logged?.data).toMatchObject({ dagId: testDagId, runId: testRunId, error: expect.stringContaining("secret-key") });
  });

  it.each(failures)("%s from the renewal only warns for an unbudgeted run", async (_label, retainSpend) => {
    const { retainSpend: renew, logs } = await contextFailingWith(retainSpend);
    expect(await renew()).toEqual(ok(undefined));
    expect(logs.find((line) => line.msg === "Spend retention failed")?.level).toBe("warn");
  });

  it("renews nothing for an authoritative ledger, which owns its own retention", async () => {
    const capable = capableRedis();
    const shared: SharedInfra = {
      ...sharedWithRedis(fakeLlm(10, 5).llm, capable.redis, collectLogs().logger),
      spendLedger: { ...createInMemorySpendLedger(), metadata: { role: "authoritative", backend: "file", durability: "restart" } },
    };
    const { retainSpend } = await createNodeContextForDag(
      shared, makeDag(), testRunId, new AbortController().signal,
    );
    await retainSpend();
    expect(capable.retentions).toEqual([]);
  });
});

