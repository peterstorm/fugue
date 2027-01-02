import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { z } from "zod";
import { costBreakdownOfTurns, costBreakdownUsd, costRatesFor, spendOfCall, spendOfTurns } from "../llm/cost.js";
import { omitOptionalNulls, openaiStrictSchema } from "../llm/openai-strict-schema.js";
import { zodToWrittenSchema } from "../llm/zod-schema.js";
import { FakeLlmClient, type FakeWithToolsScript } from "../llm/fake-client.js";
import { tool } from "../llm/tools.js";
import { withToolLoopTurnMeter, toolLoopTurnMeterOf, type ToolLoopTurnMeter } from "../llm/tool-turn-meter.js";
import { defineRouter } from "../executor/define-router.js";
import { defineDag, runDag } from "../executor/index.js";
import { createLlmNode } from "../nodes/llm.js";
import { createLlmWithToolsNode } from "../nodes/llm-with-tools.js";
import { createTransformNode } from "../nodes/transform.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { ok } from "../types/result.js";
import { tokensOnly } from "../types/token-usage.js";
import { DAG_INPUT, dagId, runId } from "../types/ids.js";
import type { LlmClient, LlmRequest } from "../types/llm.js";
import { resourceName } from "../types/witness.js";
import { stubSendWithTools } from "./_llm-mocks.js";

const Text = z.object({ text: z.string() });
const Said = z.object({ said: z.string() });
const D = dagId("fixes-235-dag");

describe("OpenAI strict schema translation — pure", () => {
  const Complex = z.object({
    a: z.string().optional(),
    b: z.string(),
    c: z.number().min(1).max(10),
    d: z.array(z.string()).min(2),
    e: z.string().nullable(),
    f: z.enum(["x", "y"]),
    g: z.literal(true),
  });

  it("makes every property required, optional fields nullable, and folds constraints into descriptions", () => {
    const written = zodToWrittenSchema(Complex);
    const strict = openaiStrictSchema(written);
    expect(strict).toBeDefined();
    if (strict === undefined) return;
    const object = strict as {
      readonly required: readonly string[];
      readonly additionalProperties: boolean;
      readonly properties: Record<string, Record<string, unknown>>;
    };
    expect(object.additionalProperties).toBe(false);
    expect(object.required).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(object.properties.a?.type).toEqual(["string", "null"]);
    expect(object.properties.b?.type).toBe("string");
    expect(object.properties.e?.type).toEqual(["string", "null"]);
    const cDescription = String(object.properties.c?.description ?? "");
    expect(cDescription).toContain("minimum");
    expect(cDescription).toContain("maximum");
    expect(String(object.properties.d?.description ?? "")).toContain("minItems");
    expect(object.properties.f?.enum).toEqual(["x", "y"]);
    expect(object.properties.g?.enum).toEqual([true]);
  });

  it("returns undefined for records, tuples and untyped values", () => {
    for (const schema of [
      z.object({ counts: z.record(z.string(), z.number()) }),
      z.tuple([z.string(), z.number()]),
      z.any(),
    ]) {
      expect(openaiStrictSchema(zodToWrittenSchema(schema))).toBeUndefined();
    }
  });

  it("removes nulls only at optional positions, including nested objects and arrays", () => {
    const Nested = z.object({
      top: z.string(),
      optionalObject: z.object({ inner: z.string() }).optional(),
      items: z.array(z.object({ keep: z.string(), drop: z.string().optional() })),
    });
    const written = zodToWrittenSchema(Nested);
    const value = { top: null, optionalObject: null, items: [{ keep: null, drop: null }] };
    expect(omitOptionalNulls(written, value)).toEqual({ top: null, items: [{ keep: null }] });
  });

  it("property: omitting nulls at optional positions is idempotent and preserves present values", async () => {
    const written = zodToWrittenSchema(z.object({ a: z.string().optional(), b: z.string() }));
    await fc.assert(
      fc.property(
        fc.record({ a: fc.option(fc.string(), { nil: undefined }), b: fc.string() }),
        ({ a, b }) => {
          const input = { a: a === undefined ? null : a, b };
          const out = omitOptionalNulls(written, input) as Record<string, unknown>;
          expect(Object.hasOwn(out, "a")).toBe(a !== undefined);
          expect(out.a).toBe(a);
          expect(out.b).toBe(b);
          expect(omitOptionalNulls(written, out)).toEqual(out);
        },
      ),
    );
  });
});

describe("multi-turn pricing — per turn, not on the sum", () => {
  const model = "claude-haiku-5-5";

  it("prices each turn by its own prompt size, unlike pricing the summed usage", () => {
    const rates = costRatesFor(model);
    const turns = [tokensOnly(90_000, 1_000), tokensOnly(90_000, 1_000)];
    const perTurn = costBreakdownOfTurns(rates, turns);
    const summed = costBreakdownUsd(rates, tokensOnly(180_000, 2_000));
    expect(perTurn.total).toBeCloseTo(2 * costBreakdownUsd(rates, tokensOnly(90_000, 1_000)).total, 12);
    expect(perTurn.total).toBeLessThan(summed.total);
    expect(perTurn.total).toBeGreaterThan(0);
  });

  it("counts each turn as one call and prices the captured turns", () => {
    const turns = [tokensOnly(90_000, 1_000), tokensOnly(90_000, 1_000)];
    const spend = spendOfTurns(model, turns);
    const summedSpend = spendOfCall(model, tokensOnly(180_000, 2_000));
    expect(spend.calls).toBe(2);
    expect(spend.tokens).toBe(182_000);
    expect(spend.usage).toBe("known");
    expect(spend.usd.kind).toBe("priced");
    if (spend.usd.kind === "priced" && summedSpend.usd.kind === "priced") {
      expect(spend.usd.micros).toBeLessThan(summedSpend.usd.micros);
    }
  });

  it("prices an unpriced model's turns as unpriced without dropping calls", () => {
    const spend = spendOfTurns("unpriced-model-235", [tokensOnly(1, 1), tokensOnly(2, 2)]);
    expect(spend.calls).toBe(2);
    expect(spend.usage).toBe("known");
    expect(spend.usd.kind).toBe("unpriced");
    if (spend.usd.kind === "unpriced") expect([...spend.usd.models]).toEqual(["unpriced-model-235"]);
  });

  it("property: the turn breakdown is the sum of each turn's own breakdown", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom("claude-haiku-5-5", "gpt-4o"),
        fc.array(fc.record({ uncached: fc.nat(120_000), cached: fc.nat(120_000), out: fc.nat(2_000) }), { minLength: 1, maxLength: 5 }),
        (pricedModel, turns) => {
          const rates = costRatesFor(pricedModel);
          const usages = turns.map(({ uncached, cached, out }) => ({ ...tokensOnly(uncached + cached, out), cacheReadTokens: cached }));
          const expected = usages.reduce((sum, usage) => sum + costBreakdownUsd(rates, usage).total, 0);
          expect(costBreakdownOfTurns(rates, usages).total).toBeCloseTo(expected, 10);
        },
      ),
    );
  });
});

describe("withToolLoopTurnMeter", () => {
  it("attaches a non-enumerable turn meter that does not survive a plain spread", () => {
    const meter: ToolLoopTurnMeter = {
      admit: async () => ok(undefined),
      settle: async () => ok(undefined),
    };
    const ctx = makeNodeContext({ runId: runId("meter-run"), dagId: D, llm: null });
    const wrapped = withToolLoopTurnMeter(ctx, meter);
    expect(toolLoopTurnMeterOf(wrapped)).toBe(meter);
    expect(Object.keys(wrapped)).toEqual(Object.keys(ctx));
    expect(toolLoopTurnMeterOf({ ...wrapped })).toBeUndefined();
  });
});

describe("createLlmWithToolsNode — validation retry and effects", () => {
  const Order = z.object({ id: z.string() });
  const input = { id: "o-1" };
  const pureTool = tool({
    name: "look",
    description: "read a record",
    inputSchema: Order,
    outputSchema: Said,
    sideEffects: { kind: "none" },
    run: async () => ({ said: "tool" }),
  });
  const actingTool = tool({
    name: "charge",
    description: "charge an order",
    inputSchema: Order,
    outputSchema: Said,
    sideEffects: { kind: "writes", resource: resourceName("psp:orders"), safeToRepeat: "sets a status" },
    run: async () => ({ said: "charged" }),
  });

  const runNode = async (tools: readonly (typeof pureTool)[], script: FakeWithToolsScript) => {
    const node = createLlmWithToolsNode({
      id: "agent",
      inputSchema: Order,
      outputSchema: Said,
      model: "m",
      tools,
      buildUser: ({ id }) => id,
    });
    const dag = defineDag({
      id: "agent-dag",
      nodes: { agent: { ...node, retry: { backoffMs: [0] as const } } },
      edges: [{ from: DAG_INPUT, to: "agent" }],
      outputNodeId: "agent",
    });
    const ctx = makeNodeContext({
      runId: runId("retry-run"),
      dagId: dag.id,
      llm: new FakeLlmClient(new Map(), { withToolsScript: script }),
    });
    return runDag(dag, input, ctx);
  };

  it("retries once on llm-output-invalid when its tools are side-effect free", async () => {
    let invocations = 0;
    const script: FakeWithToolsScript = () => {
      invocations++;
      return invocations === 1
        ? { type: "final", content: { wrong: "shape" } }
        : { type: "final", content: { said: "ok" } };
    };
    expect(await runNode([pureTool], script)).toEqual(ok({ said: "ok" }));
    expect(invocations).toBe(2);
  });

  it("never re-runs a loop with an effectful tool for FR-021", async () => {
    let invocations = 0;
    const script: FakeWithToolsScript = () => {
      invocations++;
      return { type: "final", content: { wrong: "shape" } };
    };
    const result = await runNode([actingTool], script);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("retry-exhausted");
      if (result.error.kind === "retry-exhausted") {
        expect(result.error.attempts).toBe(1);
        expect(result.error.rootErrorKind).toBe("llm-output-invalid");
      }
    }
    expect(invocations).toBe(1);
  });
});

describe("createLlmNode — tracer", () => {
  it("forwards ctx.tracer into the structured request", async () => {
    const seenTracers: unknown[] = [];
    const llm: LlmClient = {
      provider: "anthropic",
      sendStructured: async <O,>(req: LlmRequest<O>) => {
        seenTracers.push(req.tracer);
        return ok({ output: req.schema.parse({ text: "ok" }), rawText: "{}", ...tokensOnly(1, 1) });
      },
      sendWithTools: stubSendWithTools,
    };
    const node = createLlmNode({
      id: "llm",
      inputSchema: Text,
      outputSchema: Text,
      promptName: "write",
      model: "m",
      buildInput: ({ text }) => ({ text }),
    });
    const dag = defineDag({
      id: "llm-tracer-dag",
      nodes: { llm: node },
      edges: [{ from: DAG_INPUT, to: "llm" }],
      outputNodeId: "llm",
    });
    const tracer = { withSpan: async <T,>(_n: string, _t: string, fn: () => Promise<T>): Promise<T> => fn() };
    const ctx = makeNodeContext({
      runId: runId("tracer-run"),
      dagId: dag.id,
      llm,
      prompts: { get: () => "Write {{text}}" },
      tracer,
    });
    expect(await runDag(dag, { text: "hi" }, ctx)).toEqual(ok({ text: "ok" }));
    expect(seenTracers[0]).toBe(tracer);
  });
});

describe("defineRouter — classifier output types flow to cases", () => {
  it("type-checks `when` and `whenPredicate` against the classifier's output schema", () => {
    const classifier = createTransformNode({
      id: "classify",
      inputSchema: z.object({ query: z.string() }),
      outputSchema: z.object({ category: z.enum(["simple", "complex"]) }),
      transform: () => ok({ category: "simple" as const }),
    });
    const handle = (id: string) => createTransformNode({
      id,
      inputSchema: z.object({ category: z.enum(["simple", "complex"]) }),
      outputSchema: Said,
      transform: () => ok({ said: id }),
    });
    const dag = defineRouter({
      id: "typed-router",
      classifier,
      cases: {
        simple: { when: (out) => out.category === "simple", to: handle("handle-simple") },
        complex: {
          whenPredicate: { label: "complex", version: 1, check: (out) => out.category === "complex" },
          to: handle("handle-complex"),
        },
      },
      default: handle("fallback"),
    });
    expect(dag.edges.some((edge) => "when" in edge)).toBe(true);
  });
});
