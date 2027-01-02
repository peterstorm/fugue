import { describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  DagDefinitionError,
  DAG_INPUT,
  createFetchNode,
  createTransformNode,
  defineDagFromArray,
  defineRouter,
  dagId,
  ok,
  nodeId,
} from "../index.js";
import { validateDagShape } from "../executor/validate-dag.js";
import type { DagDefInput, Predicate } from "../types/dag.js";
import { isConditionalEdge, isDefaultEdge } from "../types/dag.js";
import type { DagId, RunId } from "../types/ids.js";
import { runDagStateful } from "../dag-runtime/run-dag-stateful.js";
import { testNodeContext } from "./_context-factories.js";

const classifier = createFetchNode({
  id: "classify",
  inputSchema: z.object({ topic: z.enum(["billing", "support"]) }),
  outputSchema: z.enum(["billing", "support"]),
  fetch: async (input) => ok(input.topic),
});

const billingHandler = createTransformNode({
  id: "handle-billing",
  inputSchema: z.any(),
  outputSchema: z.object({ handled: z.literal("billing") }),
  transform: () => ok({ handled: "billing" as const }),
});

const supportHandler = createTransformNode({
  id: "handle-support",
  inputSchema: z.any(),
  outputSchema: z.object({ handled: z.literal("support") }),
  transform: () => ok({ handled: "support" as const }),
});

const completeCases = {
  billing: { to: billingHandler },
  support: { to: supportHandler },
} as const;

const capture = (build: () => unknown): unknown => {
  try {
    build();
  } catch (e) {
    return e;
  }
  return undefined;
};

const expectRouterError = (caught: unknown, message: string): void => {
  expect(caught).toBeInstanceOf(DagDefinitionError);
  expect((caught as DagDefinitionError).detail.kind).toBe("validation");
  expect((caught as Error).message).toContain(message);
};

describe("defineRouter exhaustive mode", () => {
  it("wires every enum value to its target with no default edge", () => {
    const dag = defineRouter({
      id: "exhaustive-router",
      classifier,
      exhaustive: true,
      cases: completeCases,
    });

    expect(dag.nodes).toHaveLength(3);
    expect(dag.edges).toHaveLength(3);
    expect(dag.edges.filter(isDefaultEdge)).toHaveLength(0);
    const conditions = dag.edges.filter(isConditionalEdge);
    expect(conditions.map((edge) => edge.when.label)).toEqual(["billing", "support"]);
    expect(conditions.map((edge) => edge.to)).toEqual([
      nodeId("handle-billing"),
      nodeId("handle-support"),
    ]);
    expect(dag.exhaustiveRouters).toEqual({ classify: ["billing", "support"] });
    expect(dag.provenance).toBe("router");
  });

  it("routes each enum output at runtime to its handler", async () => {
    const dag = defineRouter({
      id: "exhaustive-runtime",
      classifier,
      exhaustive: true,
      cases: completeCases,
    });
    const context = testNodeContext({ runId: "r" as RunId, dagId: dag.id as DagId });

    const billing = await runDagStateful<unknown, { handled: string }>(
      dag,
      { topic: "billing" },
      context,
    );
    expect(billing.ok).toBe(true);
    if (billing.ok) expect(billing.value).toEqual({ handled: "billing" });

    const support = await runDagStateful<unknown, { handled: string }>(
      dag,
      { topic: "support" },
      context,
    );
    expect(support.ok).toBe(true);
    if (support.ok) expect(support.value).toEqual({ handled: "support" });
  });

  it("requires every enum value in cases at the type level and at runtime", () => {
    let missing: unknown;
    try {
      // @ts-expect-error — exhaustive cases must include every enum value
      defineRouter({ id: "missing", classifier, exhaustive: true, cases: { billing: { to: billingHandler } } });
    } catch (e) {
      missing = e;
    }
    expectRouterError(missing, "missing 'support'");

    const extra = capture(() =>
      // @ts-expect-error — exhaustive cases may not add a value outside the enum
      defineRouter({ id: "extra", classifier, exhaustive: true, cases: { billing: { to: billingHandler }, support: { to: supportHandler }, other: { to: supportHandler } } }),
    );
    expectRouterError(extra, "unexpected 'other'");
  });

  it("refuses a default branch", () => {
    const caught = capture(() =>
      // @ts-expect-error — exhaustive mode does not allow default
      defineRouter({ id: "with-default", classifier, exhaustive: true, cases: completeCases, default: billingHandler }),
    );
    expectRouterError(caught, "does not allow a default");
  });

  it("refuses a classifier that is not a z.enum", () => {
    const nonEnum = createFetchNode({
      id: "classify-string",
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.string(),
      fetch: async () => ok("anything"),
    });
    const caught = capture(() =>
      defineRouter({ id: "non-enum", classifier: nonEnum, exhaustive: true, cases: { anything: { to: billingHandler } } }),
    );
    expectRouterError(caught, "z.enum");
  });

  it("refuses a case that carries a predicate", () => {
    const caught = capture(() =>
      // @ts-expect-error — exhaustive cases map enum values directly to targets
      defineRouter({ id: "with-when", classifier, exhaustive: true, cases: { billing: { when: () => true, to: billingHandler }, support: { to: supportHandler } } }),
    );
    expectRouterError(caught, "without when/whenPredicate");
  });

  it("validates authored exhaustive metadata against the node's enum and labels", () => {
    const make = (exhaustiveRouters: Readonly<Record<string, readonly string[]>>) => {
      const cond = (label: string, to: string): { readonly from: string; readonly to: string; readonly when: Predicate<unknown> } => ({
        from: "classify",
        to,
        when: { label, version: 1, check: () => true },
      });
      return defineDagFromArray({
        id: "authored-exhaustive",
        nodes: [classifier, billingHandler, supportHandler],
        edges: [dagInput(), cond("billing", "handle-billing"), cond("support", "handle-support")],
        exhaustiveRouters,
      });
    };
    const dagInput = () => ({ from: DAG_INPUT, to: "classify" });

    expect(make({ classify: ["billing", "support"] }).id).toBe(dagId("authored-exhaustive"));

    const mismatch = capture(() => make({ classify: ["billing"] }));
    expect(mismatch).toBeInstanceOf(DagDefinitionError);
    expect((mismatch as DagDefinitionError).message).toContain("metadata must list exactly its enum values");

    const unknownNode = capture(() => make({ missing: ["billing", "support"] }));
    expect((unknownNode as DagDefinitionError).message).toContain("unknown node 'missing'");

    const wrongEnum: DagDefInput = {
      id: "wrong-enum",
      nodes: { classify: nonEnumNode(), billing: billingHandler },
      edges: [
        { from: DAG_INPUT, to: "classify" },
        { from: "classify", to: "billing", when: { label: "anything", version: 1, check: () => true } },
      ],
      exhaustiveRouters: { classify: ["anything"] },
    };
    const wrongEnumResult = validateDagShape(wrongEnum);
    expect(wrongEnumResult.ok).toBe(false);

    const missingCase = capture(() => defineDagFromArray({
      id: "missing-case-metadata",
      nodes: [classifier, billingHandler],
      edges: [dagInput(), { from: "classify", to: "handle-billing", when: { label: "billing", version: 1, check: () => true } }],
      exhaustiveRouters: { classify: ["billing", "support"] },
    }));
    expectRouterError(missingCase, "missing cases for: 'support'");
  });
});

const nonEnumNode = () =>
  createFetchNode({
    id: "classify",
    inputSchema: z.object({ text: z.string() }),
    outputSchema: z.string(),
    fetch: async () => ok("anything"),
  });
