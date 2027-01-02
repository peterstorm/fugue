// Issue #70 / ADR-0140: a tool that a model calls says what it does outside and
// what a repeat of its effect does, and a declared key reaches it, scoped.

import { describe, expect, it } from "bun:test";
import { INVALID_SPAN_CONTEXT, trace } from "@opentelemetry/api";
import * as fc from "fast-check";
import { z } from "zod";
import { InMemoryCheckpointer } from "../checkpoint/checkpointer.js";
import { runDagStateful } from "../dag-runtime/run-dag-stateful.js";
import { defineDag, runDag } from "../executor/index.js";
import { FakeLlmClient, type FakeToolUseTurn, type FakeWithToolsScript } from "../llm/fake-client.js";
import { dispatchToolCall } from "../llm/tool-dispatch.js";
import { ensureToolEffects, tool, toolName } from "../llm/tools.js";
import { createFetchNode } from "../nodes/fetch.js";
import { createLlmWithToolsNode } from "../nodes/llm-with-tools.js";
import { createMapNode } from "../nodes/map.js";
import { RecordingObserver } from "../observer/observer.js";
import { toolIdempotencyKeyFor, type KeyScope } from "../shared/idempotency-key.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import {
  AI_TOOL_IDEMPOTENCY_KEY, AI_TOOL_SIDE_EFFECTS_KIND, AI_TOOL_SIDE_EFFECTS_RESOURCE,
} from "../tracing/semantic-conventions.js";
import type { DagDef } from "../types/dag.js";
import { DAG_INPUT, runId } from "../types/ids.js";
import type { AnyToolDef, ToolDef } from "../types/llm.js";
import type { ContextCacheAdapter } from "../types/node.js";
import { ok } from "../types/result.js";
import type { ToolSideEffects } from "../types/side-effects.js";
import { resourceName } from "../types/witness.js";
import { testNodeContext } from "./_context-factories.js";
import { D, N } from "./_id-helpers.js";
import { stubLlmClient } from "./_llm-mocks.js";

const PSP = resourceName("psp:refunds");
const Order = z.object({ orderId: z.string() });
const RefundInput = z.object({ orderId: z.string(), note: z.string().default("") });
const Said = z.object({ said: z.string() });
const ORDER = { orderId: "o-1" };
const BY_ORDER: ToolSideEffects<{ orderId: string }> = {
  kind: "external-call", resource: PSP, idempotencyKey: ({ orderId }) => orderId,
};

/** A tool that refunds an order, and every key the payment system was sent. */
const refunding = (name = "refund", sideEffects: ToolSideEffects<{ orderId: string }> = BY_ORDER) => {
  const sent: (string | undefined)[] = [];
  const refund = tool({
    name, description: "Refund an order", inputSchema: RefundInput, outputSchema: z.object({ done: z.boolean() }), sideEffects,
    run: async (_input, ctx) => {
      sent.push(ctx.idempotencyKey);
      return { done: true };
    },
  });
  return { refund, sent };
};

const call = (name = "refund", input: unknown = ORDER): FakeToolUseTurn => ({ type: "tool_use", calls: [{ id: "c-1", name, input }] });
const refundThenAnswer: FakeWithToolsScript = [call(), { type: "final", content: { said: "refunded" } }];

const agent = (tools: readonly AnyToolDef[], id = "agent") =>
  createLlmWithToolsNode({
    id, inputSchema: Order, outputSchema: Said, model: "m", tools, buildUser: ({ orderId }) => `Refund ${orderId}`,
  });

const dagOf = (node: ReturnType<typeof agent>, id = "support"): DagDef =>
  defineDag({
    id, nodes: { [node.id]: { ...node, retry: { backoffMs: [0] as const } } },
    edges: [{ from: DAG_INPUT, to: node.id }], outputNodeId: node.id, defaultRetryLimit: 3,
  });

interface Setting {
  readonly script?: FakeWithToolsScript;
  readonly tenant?: string;
  readonly run?: string;
  readonly cache?: ContextCacheAdapter;
}

const contextOf = (dag: DagDef, { script = refundThenAnswer, tenant, run = "run-1", cache }: Setting = {}) =>
  makeNodeContext({
    runId: runId(run), dagId: dag.id, llm: new FakeLlmClient(new Map(), { withToolsScript: script }),
    ...(tenant === undefined ? {} : { idempotencyNamespace: tenant }),
    ...(cache === undefined ? {} : { cache }),
    capabilities: { checkpointer: new InMemoryCheckpointer() },
  });

const keyIn = async (setting: Setting & { readonly dag?: string; readonly node?: string; readonly tool?: string } = {}) => {
  const { refund, sent } = refunding(setting.tool);
  const dag = dagOf(agent([refund], setting.node), setting.dag);
  const script: FakeWithToolsScript = [call(setting.tool), { type: "final", content: { said: "refunded" } }];
  expect(await runDag(dag, ORDER, contextOf(dag, { script, ...setting }))).toEqual(ok({ said: "refunded" }));
  expect(sent).toHaveLength(1);
  return sent[0]!;
};

describe("the key a tool receives", () => {
  it("is the same when the node is retried after the effect, even when the model words the call differently", async () => {
    const { refund, sent } = refunding();
    const dag = dagOf(agent([refund]));
    let loops = 0;
    const script: FakeWithToolsScript = (_req, { turn }) => {
      if (turn === 0) return call("refund", { ...ORDER, note: `attempt ${++loops}` });
      return { type: "final", content: loops < 3 ? { unreadable: true } : { said: "refunded" } };
    };
    expect((await runDagStateful(dag, ORDER, contextOf(dag, { script }))).ok).toBe(true);
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toBe(1);
    expect(sent[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is the same when the model calls the tool twice for the same command", async () => {
    const { refund, sent } = refunding();
    const dag = dagOf(agent([refund]));
    const script: FakeWithToolsScript = [call(), call(), { type: "final", content: { said: "refunded" } }];
    expect((await runDag(dag, ORDER, contextOf(dag, { script }))).ok).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]!);
  });

  it("is the same in another run, and another for another tenant, DAG, node or tool", async () => {
    const key = await keyIn();
    expect(await keyIn({ run: "run-2" })).toBe(key);
    const others = [
      await keyIn({ tenant: "acme" }), await keyIn({ tenant: "globex" }), await keyIn({ dag: "returns" }),
      await keyIn({ node: "clerk" }), await keyIn({ tool: "refund_all" }),
    ];
    expect(new Set([key, ...others]).size).toBe(6);
  });

  it("is another for each item of a map", async () => {
    const { refund, sent } = refunding();
    const child = dagOf(agent([refund]), "one-order");
    const map = createMapNode({
      id: "all", inputSchema: z.object({ orders: z.array(Order) }), outputSchema: z.array(Said),
      widthFrom: "orders", maxWidth: 2, child, childOutputSchema: Said, reduce: (answers) => ok([...answers]),
    });
    const dag = defineDag({ id: "batch", nodes: { all: map }, edges: [{ from: DAG_INPUT, to: "all" }], outputNodeId: "all" });
    expect((await runDagStateful(dag, { orders: [ORDER, ORDER] }, contextOf(dag))).ok).toBe(true);
    expect(new Set(sent).size).toBe(2);
  });

  it("is scoped by the DAG that runs, not by the DAG whose context it was given", async () => {
    const { refund, sent } = refunding();
    const inner = [dagOf(agent([refund]), "inner-a"), dagOf(agent([refund]), "inner-b")];
    const outer = dagOf(agent([refund]), "outer");
    for (const dag of inner) expect((await runDag(dag, ORDER, contextOf(outer))).ok).toBe(true);
    expect(new Set(sent).size).toBe(2);
  });

  it("is scoped by the node that runs, not by the node id its request names", async () => {
    const { refund, sent } = refunding();
    const helper = (id: string) => createFetchNode({
      id, inputSchema: Order, outputSchema: Said, requires: ["llm"] as const,
      fetch: async (_input, ctx) => {
        const answer = await ctx.llm.sendWithTools({ system: "", user: "", model: "m", tools: [refund], schema: Said, nodeId: N("shared") }, ctx);
        return answer.ok ? ok(answer.value.output) : answer;
      },
    });
    for (const id of ["first", "second"]) {
      const dag = defineDag({ id: "support", nodes: { [id]: helper(id) }, edges: [{ from: DAG_INPUT, to: id }], outputNodeId: id });
      expect((await runDag(dag, ORDER, contextOf(dag))).ok).toBe(true);
    }
    expect(new Set(sent).size).toBe(2);
  });

  it("differs for every pair of scopes that differ", async () => {
    const text = fc.constantFrom("a", "b", "a\",\"b");
    const scope = fc.record({ tenant: fc.option(text, { nil: undefined }), node: fc.constantFrom("a", "b"), tool: fc.constantFrom("a", "b"), key: text });
    type Scope = { tenant: string | undefined; node: string; tool: string; key: string };
    const keyOf = ({ tenant, node, tool: name, key }: Scope) => {
      const at: KeyScope = { idempotencyNamespace: tenant, dagId: D("d") };
      return toolIdempotencyKeyFor(at, N(node), { name, sideEffects: { kind: "writes", resource: PSP, idempotencyKey: () => key } }, null);
    };
    await fc.assert(fc.asyncProperty(scope, scope, async (a, b) => {
      expect(Bun.deepEquals(keyOf(a), keyOf(b))).toBe(Bun.deepEquals(a, b));
    }));
  });

  it("is on the tool's span with what the tool does", () => {
    const set: Record<string, unknown> = {};
    const span = Object.assign(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), {
      setAttribute: (name: string, value: unknown) => { set[name] = value; return span; },
    });
    const active = trace.getActiveSpan;
    trace.getActiveSpan = () => span;
    const { refund, sent } = refunding();
    return dispatchToolCall({ id: "c", name: "refund", input: ORDER }, [refund], testNodeContext({ llm: stubLlmClient }), N("agent"))
      .then(() => {
        expect(set).toMatchObject({
          [AI_TOOL_SIDE_EFFECTS_KIND]: "external-call", [AI_TOOL_SIDE_EFFECTS_RESOURCE]: PSP, [AI_TOOL_IDEMPOTENCY_KEY]: sent[0]!,
        });
      })
      .finally(() => { trace.getActiveSpan = active; });
  });
});

describe("the context a tool receives", () => {
  it("can be copied with its key, and a tool that throws is reported to the observer", async () => {
    const copied: unknown[] = [];
    const failing = tool({
      name: "refund", description: "", inputSchema: Order, outputSchema: Said, sideEffects: BY_ORDER,
      run: async (_input, ctx) => {
        copied.push({ ...ctx });
        throw new Error("declined");
      },
    });
    const observer = new RecordingObserver();
    const ctx = testNodeContext({ llm: stubLlmClient, observer });
    const result = await dispatchToolCall({ id: "c", name: "refund", input: ORDER }, [failing], ctx, N("agent"));
    expect(result).toMatchObject({ isError: true, content: { error: "declined" } });
    expect(copied).toMatchObject([{ runId: ctx.runId, idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(observer.events).toMatchObject([{ type: "sub-span", attributes: { "tool.error_message": "declined" } }]);
  });
});

describe("a tool written as a class", () => {
  class Refund implements ToolDef<{ orderId: string }, { said: string }> {
    readonly name = toolName("refund");
    readonly inputSchema = Order;
    readonly outputSchema = Said;
    readonly sideEffects = BY_ORDER;
    readonly refunded: string[] = [];
    get description(): string { return "Refund an order"; }
    async run({ orderId }: { orderId: string }): Promise<{ said: string }> {
      this.refunded.push(orderId);
      return { said: orderId };
    }
  }

  it.each([
    ["as it is", (refund: Refund): AnyToolDef => refund],
    ["through tool()", (refund: Refund): AnyToolDef => tool(refund)],
  ])("runs on its own object when a node is given it %s", async (_name, given) => {
    const refund = new Refund();
    const dag = dagOf(agent([given(refund)]));
    const seen: { readonly descriptions: string[]; readonly results: unknown[] } = { descriptions: [], results: [] };
    const script: FakeWithToolsScript = (req, { turn, toolResults }) => {
      seen.descriptions.push(...req.tools.map(({ description }) => description));
      seen.results.push(...toolResults);
      return turn === 0 ? call() : { type: "final", content: { said: "refunded" } };
    };
    expect(await runDag(dag, ORDER, contextOf(dag, { script }))).toEqual(ok({ said: "refunded" }));
    expect(refund.refunded).toEqual(["o-1"]);
    expect(seen.results).toMatchObject([{ isError: false, content: { said: "o-1" } }]);
    expect(new Set(seen.descriptions)).toEqual(new Set(["Refund an order"]));
  });
});

describe("a tool without a usable key", () => {
  it.each([
    ["an empty key", () => " "],
    ["a key function that throws", () => { throw new Error("no order"); }],
  ])("%s: the effect is not performed, and the model is told", async (_name, idempotencyKey) => {
    const { refund, sent } = refunding("refund", { kind: "writes", resource: PSP, idempotencyKey });
    const observer = new RecordingObserver();
    const result = await dispatchToolCall({ id: "c", name: "refund", input: ORDER }, [refund], testNodeContext({ llm: stubLlmClient, observer }), N("agent"));
    expect(sent).toEqual([]);
    expect(observer.events).toMatchObject([{ type: "sub-span", attributes: { "tool.error": true, "tool.name": "refund" } }]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("invalid_idempotency_key");
  });

  it("does not see the key of the hand-written node that runs the loop", async () => {
    const { refund, sent } = refunding("refund", { kind: "writes", resource: PSP, safeToRepeat: "sets the refund status" });
    const nodeKeys: string[] = [];
    const node = createFetchNode({
      id: "own", inputSchema: Order, outputSchema: Said, requires: ["llm"] as const,
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ orderId }) => orderId },
      fetch: async (_input, ctx) => {
        nodeKeys.push(ctx.idempotencyKey);
        const answer = await ctx.llm.sendWithTools({ system: "", user: "", model: "m", tools: [refund], schema: Said, nodeId: N("own") }, ctx);
        return answer.ok ? ok(answer.value.output) : answer;
      },
    });
    const dag = defineDag({ id: "own-loop", nodes: { own: node }, edges: [{ from: DAG_INPUT, to: "own" }], outputNodeId: "own" });
    expect((await runDag(dag, ORDER, contextOf(dag))).ok).toBe(true);
    expect(nodeKeys).toHaveLength(1);
    expect(sent).toEqual([undefined]);
  });
});

describe("the Response Cache", () => {
  const memory = () => {
    const stored = new Map<string, unknown>();
    const cache: ContextCacheAdapter = {
      get: async (key) => (stored.has(key) ? { hit: true, value: stored.get(key) } : { hit: false }),
      set: async (key, value) => { stored.set(key, value); return ok(undefined); },
    };
    return { stored, cache };
  };

  it.each([
    ["writes", { kind: "writes", resource: PSP, safeToRepeat: "sets the refund status" }, 2],
    ["external-call", BY_ORDER, 2],
    // A read is live data and a loop's answer may depend on it, so caching is
    // allowed only when no tool touches the world at all.
    ["reads", { kind: "reads", resource: PSP }, 2],
    ["none", { kind: "none" }, 1],
  ] as const satisfies readonly (readonly [string, ToolSideEffects<{ orderId: string }>, number])[])(
    "a tool that declares %s runs again for a second request unless it is pure", async (_kind, sideEffects, times) => {
      const { refund, sent } = refunding("refund", sideEffects);
      const dag = dagOf(agent([refund]));
      const { cache, stored } = memory();
      for (const run of ["run-1", "run-2"]) expect((await runDag(dag, ORDER, contextOf(dag, { cache, run }))).ok).toBe(true);
      expect(sent).toHaveLength(times);
      expect(stored.size).toBe(times === 1 ? 1 : 0);
    },
  );

  it("stays out when one tool of several acts, also when it was added to the caller's list later", async () => {
    const look = refunding("look", { kind: "reads", resource: PSP });
    const { refund, sent } = refunding();
    const { cache, stored } = memory();
    const mixed = dagOf(agent([look.refund, refund]));
    for (const run of ["run-1", "run-2"]) expect((await runDag(mixed, ORDER, contextOf(mixed, { cache, run }))).ok).toBe(true);
    expect(sent).toHaveLength(2);
    expect(stored.size).toBe(0);

    const list: AnyToolDef[] = [look.refund];
    const later = dagOf(agent(list));
    list.push(refund);
    const toolResults: unknown[] = [];
    const script: FakeWithToolsScript = (_req, seen) => {
      toolResults.push(...seen.toolResults);
      return seen.turn === 0 ? call() : { type: "final", content: { said: "refunded" } };
    };
    await runDag(later, ORDER, contextOf(later, { script, cache }));
    expect(toolResults).toMatchObject([{ isError: true, content: { error: "unknown_tool: refund" } }]);
    expect(sent).toHaveLength(2);
  });

  it("cannot be asked for with a tool that acts", () => {
    const { refund } = refunding();
    const config = { id: "agent", inputSchema: Order, outputSchema: Said, model: "m", tools: [refund], buildUser: () => "", computeCacheKey: () => "k" };
    expect(() => createLlmWithToolsNode(config)).toThrow(/tool with an effect.*remove computeCacheKey/);
  });

  it("cannot be asked for with a tool that reads", () => {
    const { refund } = refunding("look", { kind: "reads", resource: PSP });
    const config = { id: "agent", inputSchema: Order, outputSchema: Said, model: "m", tools: [refund], buildUser: () => "", computeCacheKey: () => "k" };
    expect(() => createLlmWithToolsNode(config)).toThrow(/effect or a read.*remove computeCacheKey/);
  });
});

describe("a tool that does not say what it does", () => {
  const plain = { name: "t", description: "", inputSchema: Order, outputSchema: Said, run: async () => ({ said: "" }) };

  it.each([
    ["nothing at all", undefined, /must declare sideEffects/],
    ["an unknown kind", { kind: "toString" }, /must declare sideEffects/],
    ["an effect only", { kind: "writes", resource: PSP }, /runs twice/],
    ["both answers", { kind: "writes", resource: PSP, idempotencyKey: (): string => "k", safeToRepeat: "upsert" }, /keep one/],
    ["a key that is no function", { kind: "external-call", resource: PSP, idempotencyKey: "k" }, /must be a function/],
    ["a read with a key", { kind: "reads", resource: PSP, idempotencyKey: (): string => "k" }, /changes nothing outside/],
    ["no effect, with a reason", { kind: "none", safeToRepeat: "upsert" }, /changes nothing outside/],
    ["an empty reason", { kind: "writes", resource: PSP, safeToRepeat: " " }, /must say why/],
  ])("%s is refused by the constructor, the node and the loop", async (_name, sideEffects, problem) => {
    const untyped = { ...plain, name: toolName("t"), sideEffects: sideEffects as ToolSideEffects };
    expect(() => tool(untyped)).toThrow(problem);
    expect(() => agent([untyped])).toThrow(problem);
    expect(() => ensureToolEffects([untyped])).toThrow(problem);
    const answer = await new FakeLlmClient(new Map(), { withToolsScript: refundThenAnswer }).sendWithTools(
      { system: "", user: "", model: "m", tools: [untyped], schema: Said, nodeId: N("agent") }, testNodeContext({ llm: stubLlmClient }),
    );
    expect(answer).toMatchObject({ ok: false, error: { kind: "validation" } });
  });

  it("does not compile, and `ctx` has the key exactly when one is declared", () => {
    // @ts-expect-error an effect needs a key or a reason
    expect(() => tool({ ...plain, sideEffects: { kind: "writes", resource: PSP } })).toThrow();
    // @ts-expect-error every tool says what it does
    expect(() => tool(plain)).toThrow();
    tool({
      name: "keyed", description: "", inputSchema: Order, outputSchema: Said,
      run: async (_input, ctx) => ({ said: ctx.idempotencyKey satisfies string }),
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ orderId }) => orderId },
    });
    tool({
      name: "unkeyed", description: "", inputSchema: Order, outputSchema: Said, sideEffects: { kind: "none" },
      // @ts-expect-error no key was declared
      run: async (_input, ctx) => ({ said: ctx.idempotencyKey }),
    });
  });
});
