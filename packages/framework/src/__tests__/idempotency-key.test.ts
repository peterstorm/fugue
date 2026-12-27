// Issue #108 / ADR-0118: a node that declares an idempotency key receives it,
// scoped, and an effect that declares neither a key nor why a repeat is
// harmless is refused before the first run.

import { afterEach, describe, expect, it } from "bun:test";
import { INVALID_SPAN_CONTEXT, trace } from "@opentelemetry/api";
import * as fc from "fast-check";
import { z } from "zod";
import { InMemoryCheckpointer } from "../checkpoint/checkpointer.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { idempotencyKeyFor, mappedChildNamespace, type KeyScope } from "../dag-runtime/idempotency-key.js";
import { runDagStateful } from "../dag-runtime/run-dag-stateful.js";
import type { DagMachineContext, DagPhase } from "../dag-runtime/types.js";
import { defineDag, runDag } from "../executor/index.js";
import { createFetchNode, createSourceNode } from "../nodes/fetch.js";
import { createLlmNode } from "../nodes/llm.js";
import { createMapNode } from "../nodes/map.js";
import { RecordingObserver } from "../observer/observer.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { validateDagShape } from "../shared/validate-dag.js";
import { __resetFrameworkTracer, setFrameworkTracer } from "../tracing/global-tracer.js";
import { AI_NODE_IDEMPOTENCY_KEY } from "../tracing/semantic-conventions.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import { DAG_INPUT, runId } from "../types/ids.js";
import { mapIndex } from "../types/map-index.js";
import type { NodeDef } from "../types/node.js";
import { err, ok, type Result } from "../types/result.js";
import type { KeyedSideEffects, SideEffectProfile, UnkeyedSideEffects } from "../types/side-effects.js";
import { resourceName } from "../types/witness.js";
import { D, N } from "./_id-helpers.js";

const Invoice = z.object({ invoiceId: z.string() });
const Receipt = z.object({ receipt: z.string() });
const INVOICE = { invoiceId: "inv-1" };
const PSP = resourceName("psp:charges");
const RUN = runId("run-1");

const flaky: FrameworkError = {
  kind: "node-crash", nodeId: N("charge"), retriability: "retriable", message: "timed out after the charge",
};

type Attempt = () => Result<{ receipt: string }, FrameworkError>;
const succeeds: Attempt = () => ok({ receipt: "r" });

/** A DAG that charges an invoice, and every key the payment system was sent. */
const charging = (
  { id = "billing", node = "charge", attempt = succeeds }: { id?: string; node?: string; attempt?: Attempt } = {},
) => {
  const sent: string[] = [];
  const charge = createFetchNode({
    id: node,
    inputSchema: Invoice,
    outputSchema: Receipt,
    sideEffects: { kind: "external-call", resource: PSP, idempotencyKey: ({ invoiceId }) => `charge:${invoiceId}` },
    fetch: async (_input, ctx) => {
      sent.push(ctx.idempotencyKey);
      return attempt();
    },
  });
  const dag = defineDag({
    id, nodes: { [node]: { ...charge, retry: { backoffMs: [0] as const } } }, edges: [{ from: DAG_INPUT, to: node }], outputNodeId: node, defaultRetryLimit: 3,
  });
  return { dag, sent };
};

const contextOf = (dag: DagDef, idempotencyNamespace?: string, run = RUN) =>
  makeNodeContext({
    runId: run,
    dagId: dag.id,
    ...(idempotencyNamespace !== undefined ? { idempotencyNamespace } : {}),
    capabilities: { checkpointer: new InMemoryCheckpointer() },
  });

const keyFrom = async (options: Parameters<typeof charging>[0], namespace?: string, run = RUN): Promise<string> => {
  const { dag, sent } = charging(options);
  expect(await runDag(dag, INVOICE, contextOf(dag, namespace, run))).toEqual(ok({ receipt: "r" }));
  expect(sent).toHaveLength(1);
  return sent[0]!;
};

describe("the key a node receives", () => {
  afterEach(__resetFrameworkTracer);

  it("is the same on every retry", async () => {
    let attempts = 0;
    const { dag, sent } = charging({ attempt: () => (++attempts < 3 ? err(flaky) : succeeds()) });
    const result = await runDagStateful(dag, INVOICE, contextOf(dag));
    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toBe(1);
  });

  it("is the same when a run resumes after crashing between the effect and its checkpoint", async () => {
    const { dag, sent } = charging();
    const compiled = compileDagToMachine(dag, INVOICE);
    if (!compiled.ok) throw new Error("compile failed");
    const job = createInMemoryJob<DagPhase, DagMachineContext>({
      state: compiled.value.initialState, context: compiled.value.initialContext,
    });
    let crashed = false;
    const crashingJob: typeof job = Object.create(job, {
      data: { get: () => job.data },
      updateData: { value: async (data: typeof job.data) => {
        if (sent.length === 1 && !crashed) {
          crashed = true;
          throw new Error("process died");
        }
        return job.updateData(data);
      } },
    });

    expect((await runDagStateful(dag, INVOICE, contextOf(dag), { jobLike: crashingJob })).ok).toBe(false);
    expect((await runDagStateful(dag, INVOICE, contextOf(dag), { jobLike: job })).ok).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]!);
  });

  it("is the same in another run of the same command, so asking twice charges once", async () => {
    expect(await keyFrom({}, "acme", runId("run-2"))).toBe(await keyFrom({}, "acme", runId("run-1")));
  });

  it("differs between tenants, DAGs and nodes that name the same invoice", async () => {
    const keys = await Promise.all([
      keyFrom({}), keyFrom({}, "acme"), keyFrom({}, "globex"), keyFrom({ id: "dunning" }), keyFrom({ node: "refund" }),
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("is on the node's span as it was sent, without the author's data", async () => {
    const attributes: Record<string, unknown>[] = [];
    setFrameworkTracer({
      startActiveSpan: (_name: string, options: { attributes?: Record<string, unknown> }, body: (span: unknown) => unknown) => {
        attributes.push(options.attributes ?? {});
        return body(trace.wrapSpanContext(INVALID_SPAN_CONTEXT));
      },
    } as unknown as Parameters<typeof setFrameworkTracer>[0]);
    const key = await keyFrom({});
    expect(attributes.map((a) => a[AI_NODE_IDEMPOTENCY_KEY]).filter((a) => a !== undefined)).toEqual([key]);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("inside a map", () => {
  /** A DAG with one map per name in `fans`, over `items`, whose child charges each. The predicate says which call, from 1, fails. */
  const fanOut = (id: string, sent: string[], failsAt: (call: number) => boolean = () => false, fans = ["fan"]) => {
    const pay = createFetchNode({
      id: "pay",
      inputSchema: Invoice,
      outputSchema: Receipt,
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey: ({ invoiceId }) => invoiceId },
      fetch: async (_input, { idempotencyKey }) => {
        sent.push(idempotencyKey);
        return failsAt(sent.length) ? err({ ...flaky, retriability: "non-retriable" }) : ok({ receipt: "r" });
      },
    });
    const child = defineDag({ id: "pay-one", nodes: { pay }, edges: [{ from: DAG_INPUT, to: "pay" }], outputNodeId: "pay" });
    const fan = (name: string) => createMapNode({
      id: name,
      inputSchema: z.object({ items: z.array(Invoice) }),
      outputSchema: z.number(),
      widthFrom: "items",
      maxWidth: 5,
      child,
      childOutputSchema: Receipt,
      reduce: (receipts) => ok(receipts.length),
    });
    return defineDag({
      id, nodes: Object.fromEntries(fans.map((name) => [name, fan(name)])), edges: fans.map((to) => ({ from: DAG_INPUT, to })), outputNodeId: fans[0]!,
    });
  };
  const items = [INVOICE, INVOICE, { invoiceId: "inv-2" }];

  it("each item has its own key, even two with the same input", async () => {
    const sent: string[] = [];
    const dag = fanOut("payroll", sent);
    expect(await runDag(dag, { items }, contextOf(dag))).toEqual(ok(3));
    expect(new Set(sent).size).toBe(3);
  });

  it("an item that runs again on resume keeps its key", async () => {
    const sent: string[] = [];
    const dag = fanOut("payroll", sent, (call) => call === 2);
    const ctx = contextOf(dag);
    expect((await runDag(dag, { items }, ctx)).ok).toBe(false);
    expect(await runDag(dag, { items }, ctx)).toEqual(ok(3));
    expect(sent).toHaveLength(4);
    expect(sent[2]).toBe(sent[1]!);
  });

  it("two DAGs that map over the same child do not share keys, whatever DAG id the caller's context has", async () => {
    const sent: string[] = [];
    const payroll = fanOut("payroll", sent);
    for (const dag of [payroll, fanOut("bonuses", sent)]) {
      expect(await runDag(dag, { items }, contextOf(payroll))).toEqual(ok(3));
    }
    expect(new Set(sent).size).toBe(6);
  });

  it("two tenants do not share keys", async () => {
    const sent: string[] = [];
    const dag = fanOut("payroll", sent);
    for (const tenant of ["acme", "globex"]) {
      expect(await runDag(dag, { items }, contextOf(dag, tenant))).toEqual(ok(3));
    }
    expect(new Set(sent).size).toBe(6);
  });

  it("two maps in one DAG over the same child do not share keys", async () => {
    const sent: string[] = [];
    const dag = fanOut("payroll", sent, () => false, ["salaries", "expenses"]);
    expect((await runDag(dag, { items }, contextOf(dag))).ok).toBe(true);
    expect(new Set(sent).size).toBe(6);
  });

  it("a DAG that an item runs with its own context has a key per item", async () => {
    const { dag: billing, sent } = charging();
    const delegate = createFetchNode({
      id: "delegate", inputSchema: Invoice, outputSchema: Receipt,
      fetch: (input, ctx) => runDag<typeof INVOICE, { receipt: string }>(billing, input, ctx),
    });
    const child = defineDag({ id: "one", nodes: { delegate }, edges: [{ from: DAG_INPUT, to: "delegate" }], outputNodeId: "delegate" });
    const fan = createMapNode({
      id: "fan", inputSchema: z.object({ items: z.array(Invoice) }), outputSchema: z.number(), widthFrom: "items", maxWidth: 5,
      child, childOutputSchema: Receipt, reduce: (receipts) => ok(receipts.length),
    });
    const dag = defineDag({ id: "d", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
    expect(await runDag(dag, { items }, contextOf(dag))).toEqual(ok(3));
    expect(new Set(sent).size).toBe(3);
  });
});

describe("idempotencyKeyFor", () => {
  const keyed = (idempotencyKey: (input: unknown) => string): SideEffectProfile =>
    ({ kind: "writes", resource: PSP, idempotencyKey });
  const keyIn = (scope: KeyScope, node: string, key: string) => {
    const result = idempotencyKeyFor(scope, N(node), keyed(() => key), null);
    if (!result.ok) throw new Error("expected a key");
    return result.value;
  };

  it("gives two commands the same key exactly when scope and author's key are the same", async () => {
    const text = fc.constantFrom("a", "b", "null", "a\",\"b", "[\"a\"]");
    const id = fc.constantFrom("a", "b", "null", "child", "map");
    type Command = Readonly<{ namespace: string | undefined; dag: string; node: string; item: number | undefined; key: string }>;
    const command: fc.Arbitrary<Command> = fc.record({
      namespace: fc.option(text, { nil: undefined }),
      dag: id,
      node: id,
      item: fc.option(fc.nat(2), { nil: undefined }),
      key: text,
    });
    const keyOf = ({ namespace, dag, node, item, key }: Command) => {
      const scope: KeyScope = { idempotencyNamespace: namespace, dagId: D(dag) };
      return keyIn(
        item === undefined
          ? scope
          : { idempotencyNamespace: mappedChildNamespace(scope, { mapNodeId: N("map"), index: mapIndex(item) }), dagId: D("child") },
        node, key,
      );
    };
    await fc.assert(fc.property(command, command, (one, other) => {
      expect(keyOf(one) === keyOf(other)).toBe(Bun.deepEquals(one, other));
    }), { numRuns: 2000 });
  });

  it("is undefined for a node that declares none", () => {
    expect(idempotencyKeyFor({ dagId: D("d") }, N("n"), { kind: "none" }, null)).toEqual(ok(undefined));
  });

  it.each([
    ["throws", () => { throw new Error("no invoice"); }, "threw: no invoice"],
    ["returns nothing", () => undefined as unknown as string, "must return a non-empty string"],
    ["returns a blank", () => "  ", "must return a non-empty string"],
    ["returns a promise", () => Promise.resolve("k") as unknown as string, "must return a non-empty string"],
  ])("fails the node before it runs, without a retry, when the declaration %s", async (_name, idempotencyKey, problem) => {
    let ran = 0;
    const charge = createFetchNode({
      id: "charge", inputSchema: Invoice, outputSchema: Receipt,
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey },
      fetch: async () => { ran++; return succeeds(); },
    });
    const dag = defineDag({
      id: "billing", nodes: { charge }, edges: [{ from: DAG_INPUT, to: "charge" }], outputNodeId: "charge", defaultRetryLimit: 3,
    });
    const observer = new RecordingObserver();
    const result = await runDag(dag, INVOICE, makeNodeContext({ runId: RUN, dagId: dag.id, observer }));
    expect(result).toMatchObject({ ok: false, error: { kind: "node-crash", retriability: "non-retriable" } });
    expect(ran).toBe(0);
    const errors = observer.events.filter((e) => e.type === "node-error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ nodeId: "charge", error: expect.stringContaining(problem) });
  });
});

describe("defineDag and an effect that may repeat", () => {
  const withProfile = (sideEffects: object, kind = "fetch") => {
    const node = { ...createFetchNode({ id: "effect", inputSchema: Invoice, outputSchema: Receipt, fetch: async () => succeeds() }), kind, sideEffects };
    return validateDagShape({
      id: "d", nodes: { effect: node as unknown as NodeDef }, edges: [{ from: DAG_INPUT, to: "effect" }], outputNodeId: "effect",
    });
  };
  const refusal = (result: ReturnType<typeof withProfile>) =>
    !result.ok && result.error.kind === "validation" ? result.error : undefined;

  it.each(["writes", "external-call"])("refuses '%s' with neither declaration, naming both", (kind) => {
    const error = refusal(withProfile({ kind, resource: PSP }));
    expect(error?.nodeId).toBe(N("effect"));
    expect(error?.message).toContain("idempotencyKey: (input) => string");
    expect(error?.message).toContain("safeToRepeat:");
  });

  it.each([
    ["both", { idempotencyKey: () => "k", safeToRepeat: "upsert" }, "keep one"],
    ["a key that is not a function", { idempotencyKey: "k" }, "must be a function"],
    ["a blank reason", { safeToRepeat: " " }, "must say why"],
    ["a reason that is not text", { safeToRepeat: true }, "must say why"],
  ])("refuses %s", (_name, declaration, problem) => {
    expect(refusal(withProfile({ kind: "writes", resource: PSP, ...declaration }))?.message).toContain(problem);
  });

  it.each([
    ["a key", { kind: "writes", resource: PSP, idempotencyKey: () => "k" }, "fetch"],
    ["a reason", { kind: "writes", resource: PSP, safeToRepeat: "upsert by invoice id" }, "fetch"],
    ["a call with a reason", { kind: "external-call", resource: PSP, safeToRepeat: "a search" }, "fetch"],
    ["a read", { kind: "reads", resource: PSP }, "fetch"],
    ["a model call", { kind: "external-call", resource: PSP }, "llm"],
  ])("accepts %s", (_name, profile, kind) => {
    expect(withProfile(profile, kind).ok).toBe(true);
  });

  it("does not take the kind 'llm' as a licence to write", () => {
    expect(refusal(withProfile({ kind: "writes", resource: PSP }, "llm"))).toBeDefined();
  });

  it("accepts the LLM factories as they are", () => {
    const llm = createLlmNode({
      id: "ask", model: "m", promptName: "p", inputSchema: Invoice, outputSchema: Receipt, buildInput: (i) => i,
    });
    expect(() => defineDag({ id: "d", nodes: { ask: llm }, edges: [{ from: DAG_INPUT, to: "ask" }], outputNodeId: "ask" })).not.toThrow();
  });
});

// Compile-time: `bun run typecheck` fails when an expected error goes away.
describe("types", () => {
  const base = { id: "n", inputSchema: Invoice, outputSchema: Receipt };

  it("the context has the key exactly when the node declares one, in either property order", () => {
    createFetchNode({
      ...base,
      fetch: async (_input, ctx) => ok({ receipt: ctx.idempotencyKey satisfies string }),
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey: (input) => input.invoiceId },
    });
    createSourceNode({
      id: "s",
      outputSchema: Receipt,
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey: () => "nightly" },
      fetch: async (ctx) => ok({ receipt: ctx.idempotencyKey satisfies string }),
    });
    createFetchNode({
      ...base,
      sideEffects: { kind: "writes", resource: PSP, safeToRepeat: "upsert" },
      // @ts-expect-error — no key declared, none to read
      fetch: async (_input, ctx) => ok({ receipt: ctx.idempotencyKey }),
    });
    // @ts-expect-error — the default profile only reads
    createFetchNode({ ...base, fetch: async (_input, ctx) => ok({ receipt: ctx.idempotencyKey }) });
    // @ts-expect-error — the default profile only reads
    createSourceNode({ id: "s", outputSchema: Receipt, fetch: async (ctx) => ok({ receipt: ctx.idempotencyKey }) });
    expect(true).toBe(true);
  });

  it("an effect without a declaration, or with two, does not compile", () => {
    const run = async () => ok({ receipt: "r" });
    // @ts-expect-error — neither a key nor a reason
    createFetchNode({ ...base, sideEffects: { kind: "writes", resource: PSP }, fetch: run });
    // @ts-expect-error — neither a key nor a reason
    createFetchNode({ ...base, sideEffects: { kind: "external-call", resource: PSP }, fetch: run });
    // @ts-expect-error — one or the other
    createFetchNode({ ...base, sideEffects: { kind: "writes", resource: PSP, safeToRepeat: "x", idempotencyKey: () => "k" }, fetch: run });
    expect(true).toBe(true);
  });

  it("a node whose type does not say whether it declares a key may read undefined", () => {
    const wide = { kind: "writes", resource: PSP, safeToRepeat: "upsert" } as KeyedSideEffects | UnkeyedSideEffects;
    createFetchNode({
      ...base,
      sideEffects: wide,
      fetch: async (_input, ctx) => {
        // @ts-expect-error — may be undefined
        const key: string = ctx.idempotencyKey;
        return ok({ receipt: key });
      },
    });
    createSourceNode({ id: "s", outputSchema: Receipt, sideEffects: wide, fetch: async (ctx) => ok({ receipt: ctx.idempotencyKey ?? "none" }) });
    defineDag({
      id: "d",
      nodes: {
        n: {
          id: N("n"), kind: "transform", inputSchema: Invoice, outputSchema: Receipt, requires: [], confidence: { mode: "none" },
          sideEffects: { kind: "writes", resource: PSP, safeToRepeat: "upsert" },
          run: async (_input, ctx) => {
            // @ts-expect-error — may be undefined
            const key: string = ctx.idempotencyKey;
            return ok({ receipt: key });
          },
        },
      },
      edges: [{ from: DAG_INPUT, to: "n" }],
      outputNodeId: "n",
    });
    expect(true).toBe(true);
  });

  it("a hand-written node says so in its type", () => {
    const node: NodeDef<{ invoiceId: string }, { receipt: string }, FrameworkError, readonly [], KeyedSideEffects<{ invoiceId: string }>> = {
      id: N("n"), kind: "transform", inputSchema: Invoice, outputSchema: Receipt, requires: [], confidence: { mode: "none" },
      sideEffects: { kind: "writes", resource: PSP, idempotencyKey: (input) => input.invoiceId },
      run: async (_input, ctx) => ok({ receipt: ctx.idempotencyKey }),
    };
    expect(() => defineDag({ id: "d", nodes: { n: node }, edges: [{ from: DAG_INPUT, to: "n" }], outputNodeId: "n" })).not.toThrow();
  });
});
