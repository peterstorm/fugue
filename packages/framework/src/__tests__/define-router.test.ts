import { describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  defineRouter,
  createFetchNode,
  createTransformNode,
  createEvalJudgeNode,
  defineDagFromArray,
  DAG_INPUT,
  ok,
  nodeId,
  dagId,
  DagDefinitionError,
} from "../index.js";
import { isConditionalEdge, isDefaultEdge } from "../types/dag.js";

describe("defineRouter", () => {
  const classifier = createFetchNode({
    id: "classify",
    inputSchema: z.object({ query: z.string() }),
    outputSchema: z.object({ category: z.string() }),
    fetch: async () => ok({ category: "simple" }),
  });

  const simpleHandler = createTransformNode({
    id: "handle-simple",
    inputSchema: z.object({ category: z.string() }),
    outputSchema: z.object({ done: z.boolean() }),
    transform: () => ok({ done: true }),
  });

  const complexHandler = createTransformNode({
    id: "handle-complex",
    inputSchema: z.object({ category: z.string() }),
    outputSchema: z.object({ done: z.boolean() }),
    transform: () => ok({ done: true }),
  });

  const fallback = createTransformNode({
    id: "fallback",
    inputSchema: z.object({ category: z.string() }),
    outputSchema: z.object({ done: z.boolean() }),
    transform: () => ok({ done: false }),
  });

  it("wires classifier→case targets via conditional edges plus a default edge", () => {
    const dag = defineRouter({
      id: "router-test",
      classifier,
      cases: {
        "simple-category": {
          when: (out) => (out as { category: string }).category === "simple",
          to: simpleHandler,
        },
        "complex-category": {
          when: (out) => (out as { category: string }).category === "complex",
          to: complexHandler,
        },
      },
      default: fallback,
    });

    expect(dag.id).toBe(dagId("router-test"));
    // 4 nodes: classifier + 2 case targets + default
    expect(dag.nodes).toHaveLength(4);
    // 4 edges: $input→classifier + 2 conditional + 1 default
    expect(dag.edges).toHaveLength(4);

    const conditionals = dag.edges.filter(isConditionalEdge);
    const defaults = dag.edges.filter(isDefaultEdge);
    expect(conditionals).toHaveLength(2);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({
      from: nodeId("classify"),
      to: nodeId("fallback"),
      kind: "default",
    });
  });

  it("uses the case key as the synthesized predicate label (ergonomic form)", () => {
    const dag = defineRouter({
      id: "label-test",
      classifier,
      cases: {
        "is-simple": {
          when: (out) => (out as { category: string }).category === "simple",
          to: simpleHandler,
        },
      },
      default: fallback,
    });

    const cond = dag.edges.find(isConditionalEdge);
    expect(cond?.when.label).toBe("is-simple");
    expect(cond?.when.version).toBe(1);
  });

  it("snapshots whenPredicate metadata while preserving its validated check (advanced form)", () => {
    const customPredicate = {
      label: "custom-label",
      version: 7,
      check: (value: unknown) => (value as { category: string }).category === "simple",
      minConfidence: "high" as const,
    };

    const dag = defineRouter({
      id: "predicate-test",
      classifier,
      cases: {
        "case-key-ignored": {
          whenPredicate: customPredicate,
          to: simpleHandler,
        },
      },
      default: fallback,
    });

    customPredicate.label = "mutated-after-definition";
    customPredicate.version = 99;

    const cond = dag.edges.find(isConditionalEdge);
    expect(cond?.when).not.toBe(customPredicate);
    expect(cond?.when.label).toBe("custom-label");
    expect(cond?.when.version).toBe(7);
    expect(cond?.when.minConfidence).toBe("high");
    expect(cond?.when.check).toBe(customPredicate.check);
    expect(Object.isFrozen(cond?.when)).toBe(true);
  });

  it("throws a structured DagDefinitionError on empty cases", () => {
    let captured: unknown;
    try {
      defineRouter({
        id: "empty",
        classifier,
        cases: {},
        default: fallback,
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(DagDefinitionError);
    const err = captured as DagDefinitionError;
    expect(err.dagId).toBe("empty");
    expect(err.detail.kind).toBe("validation");
  });

  it("rejects duplicate-target cases via the validator's edge-uniqueness rule", () => {
    // Two cases pointing at the same target produce two edges with
    // (from: classifier, to: simpleHandler). The validator's "at most one
    // edge per (from, to) pair" rule should surface this as a DagDefinitionError.
    let captured: unknown;
    try {
      defineRouter({
        id: "dup-targets",
        classifier,
        cases: {
          "branch-one": { when: () => true, to: simpleHandler },
          "branch-two": { when: () => false, to: simpleHandler },
        },
        default: fallback,
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(DagDefinitionError);
    const err = captured as DagDefinitionError;
    expect(err.detail.kind).toBe("duplicate-edge");
  });

  // Re-listing the SAME node is legitimate — the test above depends on it, and
  // one shared router target must collapse to one entry. Two DIFFERENT
  // definitions under one id is the authoring error: `Object.fromEntries` would
  // keep the last and drop the other with no diagnostic.
  it("rejects two different definitions sharing one node id", () => {
    const first = createTransformNode({
      id: "collide",
      inputSchema: z.any(),
      outputSchema: z.any(),
      transform: () => ok({ which: "first" }),
    });
    const second = createTransformNode({
      id: "collide",
      inputSchema: z.any(),
      outputSchema: z.any(),
      transform: () => ok({ which: "second" }),
    });

    let caught: unknown;
    try {
      defineDagFromArray({
        id: "id-collision",
        nodes: [first, second],
        edges: [{ from: DAG_INPUT, to: "collide" }],
      });
    } catch (e) { caught = e; }

    expect(caught).toBeInstanceOf(DagDefinitionError);
    const dagErr = caught as DagDefinitionError;
    expect(dagErr.detail.kind).toBe("validation");
    expect(dagErr.message).toContain("two different nodes under id 'collide'");
  });

  it("passes through evalJudges", () => {
    const judge = createEvalJudgeNode({
      id: "judge-router",
      criteria: ["accuracy"],
      rubric: { source: "inline", text: "Score 0-1 based on accuracy." },
    });
    const dag = defineRouter({
      id: "judges-router",
      classifier,
      cases: {
        "case-a": { when: () => true, to: simpleHandler },
      },
      default: fallback,
      evalJudges: [judge],
    });
    expect(dag.evalJudges).toHaveLength(1);
    expect(dag.evalJudges?.[0]?.id).toBe(nodeId("judge-router"));
  });

  it("evaluates synthesized predicate against the upstream output", () => {
    const dag = defineRouter({
      id: "eval-test",
      classifier,
      cases: {
        "is-simple": {
          when: (out) => (out as { category: string }).category === "simple",
          to: simpleHandler,
        },
      },
      default: fallback,
    });

    const cond = dag.edges.find(isConditionalEdge)!;
    expect(cond.when.check({ category: "simple" }, null)).toBe(true);
    expect(cond.when.check({ category: "other" }, null)).toBe(false);
  });

  it("accepts an outputNodeId that every route activates (the classifier)", () => {
    const dag = defineRouter({
      id: "output-test",
      classifier,
      cases: {
        "is-simple": {
          when: (out) => (out as { category: string }).category === "simple",
          to: simpleHandler,
        },
      },
      default: fallback,
      outputNodeId: "classify",
    });

    expect(dag.outputNodeId).toBe(nodeId("classify"));
  });

  it.each([
    ["the default node", "fallback"],
    ["a conditional-only case target", "handle-simple"],
  ])("rejects setting outputNodeId to %s when another route bypasses it", (_label, outputNodeId) => {
    // A conditional branch selects exactly one target; a branch target is not
    // active on the route that takes the other branch, so only a node every
    // route activates can be named as the output.
    let captured: unknown;
    try {
      defineRouter({
        id: "bad-output",
        classifier,
        cases: {
          "is-simple": {
            when: (out) => (out as { category: string }).category === "simple",
            to: simpleHandler,
          },
        },
        default: fallback,
        outputNodeId,
      });
    } catch (e) {
      captured = e;
    }
    expect(captured).toBeInstanceOf(DagDefinitionError);
    expect((captured as DagDefinitionError).detail.kind).toBe(
      "output-unreachable-under-routing",
    );
  });

  it("delegates validation: rejects an unknown outputNodeId", () => {
    expect(() =>
      defineRouter({
        id: "bad-id",
        classifier,
        cases: {
          "case-a": { when: () => true, to: simpleHandler },
        },
        default: fallback,
        outputNodeId: "does-not-exist",
      }),
    ).toThrow();
  });

  it("types both case forms from the classifier's output schema", () => {
    const dag = defineRouter({
      id: "typed-cases",
      classifier,
      cases: {
        simple: { when: (output) => output.category === "simple", to: simpleHandler },
        complex: {
          whenPredicate: {
            label: "complex",
            version: 1,
            check: (output) => output.category === "complex",
          },
          to: complexHandler,
        },
      },
      default: fallback,
    });
    const conditions = dag.edges.filter(isConditionalEdge);
    expect(conditions).toHaveLength(2);
    expect(conditions[0]?.when.check({ category: "simple" }, null)).toBe(true);
    expect(conditions[1]?.when.check({ category: "complex" }, null)).toBe(true);
  });
});
