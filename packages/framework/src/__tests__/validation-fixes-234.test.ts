// Issue #234 — DAG validation rejects structural failures at authoring time:
// cycles in top-level and mapped-child graphs, explicit outputs that a route
// can bypass, fan-in key mismatches inside mapped children, and mapped-fan
// checkpoints gated by the child DAG's fingerprint.

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { analyzeDag } from "../cli/lint-checks.js";
import { InMemoryCheckpointer } from "../checkpoint/checkpointer.js";
import { dagFingerprint } from "../checkpoint/fingerprint.js";
import { defineDag } from "../executor/index.js";
import { DagDefinitionError, defineDagFromArray } from "../executor/define-dag.js";
import { runDag } from "../executor/run-dag.js";
import { createSourceNode } from "../nodes/fetch.js";
import { createMapNode } from "../nodes/map.js";
import { createTransformNode } from "../nodes/transform.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { snapshotMappedChild } from "../shared/validate-dag.js";
import type { DagDef } from "../types/dag.js";
import { DAG_INPUT, dagId, nodeId, runId } from "../types/ids.js";
import { ok } from "../types/result.js";

const transform = (id: string) =>
  createTransformNode({
    id,
    inputSchema: z.any(),
    outputSchema: z.any(),
    transform: (input) => ok(input),
  });

const predicate = (label: string, check: (value: unknown) => boolean) => ({
  label,
  version: 1,
  check,
});

const outerWithChild = (child: DagDef): DagDef => {
  const fan = createMapNode({
    id: "fan",
    inputSchema: z.object({ items: z.array(z.number()) }),
    outputSchema: z.array(z.number()),
    widthFrom: "items",
    maxWidth: 8,
    child,
    childOutputSchema: z.number(),
    reduce: (items) => ok([...items]),
  });
  return defineDag({
    id: "outer",
    nodes: { fan },
    edges: [{ from: DAG_INPUT, to: "fan" }],
    outputNodeId: "fan",
  });
};

describe("issue #234 — cyclic graphs fail at definition and lint", () => {
  it("defineDag rejects a cycle with a structured cycle-detected error", () => {
    let caught: unknown;
    try {
      defineDag({
        id: "cycle",
        nodes: { A: transform("A"), B: transform("B") },
        edges: [
          { from: DAG_INPUT, to: "A" },
          { from: "A", to: "B" },
          { from: "B", to: "A" },
        ],
        outputNodeId: "A",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DagDefinitionError);
    const definitionError = caught as DagDefinitionError;
    expect(definitionError.detail.kind).toBe("cycle-detected");
    if (definitionError.detail.kind === "cycle-detected") {
      expect(new Set(definitionError.detail.nodeIds)).toEqual(new Set([nodeId("A"), nodeId("B")]));
    }
  });

  it("a forged cyclic DAG is rejected by lint without running or throwing", () => {
    const base = defineDag({
      id: "cycle-lint",
      nodes: { A: transform("A"), B: transform("B") },
      edges: [
        { from: DAG_INPUT, to: "A" },
        { from: "A", to: "B" },
      ],
      outputNodeId: "B",
    });
    const forged: DagDef = {
      ...base,
      edges: [
        { from: nodeId("A"), to: nodeId("B"), kind: "unconditional" },
        { from: nodeId("B"), to: nodeId("A"), kind: "unconditional" },
      ],
    };
    const errors = analyzeDag(forged).errors;
    expect(errors[0]).toMatchObject({ kind: "dag-definition-error" });
    if (errors[0]?.kind === "dag-definition-error") {
      expect(errors[0].detail.kind).toBe("cycle-detected");
      expect(errors[0].message).toContain("cycle detected");
    }
  });

  it("a mapped child with a cycle is refused when the map node is built", () => {
    const base = defineDag({
      id: "child",
      nodes: { A: transform("A"), B: transform("B") },
      edges: [
        { from: DAG_INPUT, to: "A" },
        { from: "A", to: "B" },
      ],
      outputNodeId: "B",
    });
    const cyclicChild: DagDef = {
      ...base,
      edges: [
        { from: nodeId("A"), to: nodeId("B"), kind: "unconditional" },
        { from: nodeId("B"), to: nodeId("A"), kind: "unconditional" },
      ],
    };
    const snapshot = snapshotMappedChild(nodeId("fan"), cyclicChild);
    expect(snapshot.ok ? "ok" : snapshot.error.kind).toBe("cycle-detected");
    expect(() =>
      createMapNode({
        id: "fan",
        inputSchema: z.object({ items: z.array(z.number()) }),
        outputSchema: z.array(z.number()),
        widthFrom: "items",
        maxWidth: 4,
        child: cyclicChild,
        childOutputSchema: z.number(),
        reduce: (items) => ok([...items]),
      }),
    ).toThrow(/cycle detected/);
  });
});

describe("issue #234 — explicit outputNodeId must be active on every route", () => {
  const branchDag = (outputNodeId?: string) =>
    defineDagFromArray({
      id: "routes",
      nodes: [transform("router"), transform("left"), transform("right"), transform("join")],
      edges: [
        { from: DAG_INPUT, to: "router" },
        { from: "router", to: "left", kind: "conditional", when: predicate("left", () => true) },
        { from: "router", to: "right", kind: "default" },
        { from: "left", to: "join" },
        { from: "right", to: "join" },
      ],
      ...(outputNodeId === undefined ? {} : { outputNodeId }),
    });

  it.each(["left", "right"])("rejects the branch-only output '%s' when another route bypasses it", (outputNodeId) => {
    let caught: unknown;
    try {
      branchDag(outputNodeId);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DagDefinitionError);
    const definitionError = caught as DagDefinitionError;
    expect(definitionError.detail).toMatchObject({
      kind: "output-unreachable-under-routing",
      outputNodeId: nodeId(outputNodeId),
    });
  });

  it("accepts an output every route converges on", () => {
    const dag = branchDag("join");
    expect(dag.outputNodeId).toBe(nodeId("join"));
  });

  it("accepts omitting outputNodeId when routing selects which node produces the result", () => {
    const dag = branchDag();
    expect(dag.outputNodeId).toBeUndefined();
  });

  it("rejects a partially-converged nested route that can still bypass the output", () => {
    const dag: Parameters<typeof defineDag>[0] = {
      id: "nested-routes",
      nodes: {
        router: transform("router"),
        left: transform("left"),
        right: transform("right"),
        join: transform("join"),
        bypass: transform("bypass"),
      },
      edges: [
        { from: DAG_INPUT, to: "router" },
        { from: "router", to: "left", when: predicate("left", () => true) },
        { from: "router", to: "right", kind: "default" },
        { from: "left", to: "join" },
        { from: "right", to: "bypass", when: predicate("bypass", () => true) },
        { from: "right", to: "join", kind: "default" },
      ],
      outputNodeId: "join",
    };
    expect(() => defineDag(dag)).toThrow(DagDefinitionError);
    try {
      defineDag(dag);
    } catch (error) {
      expect(error).toBeInstanceOf(DagDefinitionError);
      expect((error as DagDefinitionError).detail.kind).toBe("output-unreachable-under-routing");
    }
  });
});

describe("issue #234 — fan-in key lint reaches mapped children", () => {
  const A = z.object({ a: z.number() });
  const B = z.object({ b: z.number() });
  const srcA = createSourceNode({ id: "src-a", outputSchema: A, fetch: async () => ok({ a: 1 }) });
  const srcB = createSourceNode({ id: "src-b", outputSchema: B, fetch: async () => ok({ b: 2 }) });
  const brokenJoin = createTransformNode({
    id: "join",
    inputSchema: z.object({ "src-a": A, typo: B }),
    outputSchema: z.number(),
    transform: () => ok(1),
  });

  it("reports a fan-in key mismatch inside a map node's child DAG", () => {
    const child = defineDag({
      id: "child",
      nodes: { "src-a": srcA, "src-b": srcB, join: brokenJoin },
      edges: [
        { from: "src-a", to: "join" },
        { from: "src-b", to: "join" },
      ],
      outputNodeId: "join",
    });
    expect(analyzeDag(outerWithChild(child)).errors).toEqual([
      expect.objectContaining({
        kind: "fan-in-key-mismatch",
        nodeId: nodeId("join"),
        missingKeys: ["src-b"],
        extraKeys: ["typo"],
      }),
    ]);
  });
});

describe("issue #234 — mapped-fan checkpoints gate on the child DAG fingerprint", () => {
  const childWith = (id: "simple" | "extended") => {
    const double = createTransformNode({
      id: "double",
      inputSchema: z.number(),
      outputSchema: z.number(),
      transform: (n) => ok(n * 2),
    });
    if (id === "simple") {
      return defineDag({
        id: "child",
        nodes: { double },
        edges: [{ from: DAG_INPUT, to: "double" }],
        outputNodeId: "double",
      });
    }
    const plusOne = createTransformNode({
      id: "plus-one",
      inputSchema: z.number(),
      outputSchema: z.number(),
      transform: (n) => ok(n + 1),
    });
    return defineDag({
      id: "child",
      nodes: { double, "plus-one": plusOne },
      edges: [
        { from: DAG_INPUT, to: "double" },
        { from: "double", to: "plus-one" },
      ],
      outputNodeId: "plus-one",
    });
  };

  const runWithChild = (child: DagDef, checkpointer: InMemoryCheckpointer) =>
    runDag(
      outerWithChild(child),
      { items: [1, 2] },
      makeNodeContext({
        runId: runId("mapped-fingerprint-run"),
        dagId: dagId("outer"),
        capabilities: { checkpointer },
      }),
    );

  it("refuses to resume a fan after the child DAG's structure changes", async () => {
    const checkpointer = new InMemoryCheckpointer();
    const original = childWith("simple");
    const redeployed = childWith("extended");
    expect(await runWithChild(original, checkpointer)).toEqual(ok([2, 4]));

    const result = await runWithChild(redeployed, checkpointer);
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "checkpoint-version-mismatch",
        runId: runId("mapped-fingerprint-run"),
        expected: dagFingerprint(redeployed),
        actual: dagFingerprint(original),
      },
    });
  });
});
