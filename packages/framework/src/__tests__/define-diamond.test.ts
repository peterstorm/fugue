import { describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  defineDiamond,
  createFetchNode,
  createTransformNode,
  createEvalJudgeNode,
  ok,
  nodeId,
  dagId,
} from "../index.js";

describe("defineDiamond", () => {
  const source = createFetchNode({
    id: "source",
    inputSchema: z.object({ x: z.number() }),
    outputSchema: z.object({ trigger: z.boolean() }),
    fetch: async () => ok({ trigger: true }),
  });

  const branchA = createFetchNode({
    id: "branch-a",
    inputSchema: z.object({ trigger: z.boolean() }),
    outputSchema: z.object({ a: z.string() }),
    fetch: async () => ok({ a: "alpha" }),
  });

  const branchB = createFetchNode({
    id: "branch-b",
    inputSchema: z.object({ trigger: z.boolean() }),
    outputSchema: z.object({ b: z.string() }),
    fetch: async () => ok({ b: "bravo" }),
  });

  const join = createTransformNode({
    id: "join",
    inputSchema: z.object({
      "branch-a": z.object({ a: z.string() }),
      "branch-b": z.object({ b: z.string() }),
    }),
    outputSchema: z.object({ merged: z.boolean() }),
    transform: () => ok({ merged: true }),
  });

  it("wires source→branches→join with join as output", () => {
    const dag = defineDiamond({
      id: "diamond-test",
      source,
      branches: [branchA, branchB],
      join,
    });

    expect(dag.id).toBe(dagId("diamond-test"));
    expect(dag.nodes).toHaveLength(4);
    // 5 edges: $input→source, source→a, source→b, a→join, b→join
    expect(dag.edges).toHaveLength(5);
    expect(dag.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: "$input", to: nodeId("source"), kind: "unconditional" }),
        expect.objectContaining({ from: nodeId("source"), to: nodeId("branch-a") }),
        expect.objectContaining({ from: nodeId("source"), to: nodeId("branch-b") }),
        expect.objectContaining({ from: nodeId("branch-a"), to: nodeId("join") }),
        expect.objectContaining({ from: nodeId("branch-b"), to: nodeId("join") }),
      ]),
    );
    expect(dag.outputNodeId).toBe(nodeId("join"));
  });

  it("passes through evalJudges", () => {
    const judge = createEvalJudgeNode({
      id: "judge-diamond",
      criteria: ["accuracy"],
      rubric: { source: "inline", text: "Score 0-1 based on accuracy." },
    });
    const dag = defineDiamond({
      id: "judges-diamond",
      source,
      branches: [branchA, branchB],
      join,
      evalJudges: [judge],
    });
    expect(dag.evalJudges).toHaveLength(1);
    expect(dag.evalJudges?.[0]?.id).toBe(nodeId("judge-diamond"));
  });

  it("supports a single branch (degenerate diamond, A→B→C)", () => {
    const dag = defineDiamond({
      id: "single-branch",
      source,
      branches: [branchA],
      // One source delivers its bare output, not an object keyed by branch id.
      join: { ...join, inputSchema: branchA.outputSchema },
    });

    expect(dag.nodes).toHaveLength(3);
    // 3 edges: $input→source, source→branch-a, branch-a→join
    expect(dag.edges).toHaveLength(3);
    expect(dag.outputNodeId).toBe(nodeId("join"));
  });

  it("passes through retryLimits", () => {
    const dag = defineDiamond({
      id: "retry-diamond",
      source,
      branches: [branchA, branchB],
      join,
      defaultRetryLimit: 3,
      retryLimits: { "branch-a": 5 },
    });

    expect(dag.defaultRetryLimit).toBe(3);
    expect(dag.retryLimits).toEqual({ "branch-a": 5 });
  });
});
