// enrichHumanRespondedEvent's error arms: which node a failed reroute blames.

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { defineDag } from "../executor/define-dag.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { enrichHumanRespondedEvent } from "../dag-runtime/reroute.js";
import type { DagMachineContext } from "../dag-runtime/types.js";
import type { NodeDef } from "../types/node.js";
import { DAG_INPUT } from "../types/ids.js";
import { ok } from "../types/result.js";
import { N } from "./_id-helpers.js";
import { type NodeOverride, brandedOverride } from "./_node-override.js";

const makeNode = (id: string, overrides: NodeOverride = {}): NodeDef<unknown, unknown> => ({
  // @ts-expect-error — branded ID test fixture
  id,
  kind: "transform",
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: async () => ok(null as unknown),
  requires: [],
  sideEffects: { kind: "none" },
  confidence: { mode: "none" },
  ...brandedOverride(overrides),
});

// Waves: [router] → [yes, no] → [reviewer]. The router's conditional predicate
// throws, so re-deciding it during a reroute past wave 0 is malformed.
const contextWithRouterOutput = (): DagMachineContext => {
  const dag = defineDag({
    id: "reroute-blame",
    nodes: {
      router: makeNode("router"),
      yes: makeNode("yes"),
      no: makeNode("no"),
      reviewer: makeNode("reviewer", { humanReview: { prompt: "review" } }),
    },
    edges: [
      { from: DAG_INPUT, to: "router" },
      {
        from: "router",
        to: "yes",
        when: { label: "throws", version: 1, check: () => { throw new Error("predicate boom"); } },
      },
      { from: "router", to: "no", kind: "default" },
      { from: "no", to: "reviewer" },
    ],
  });
  const compiled = compileDagToMachine(dag, null);
  if (!compiled.ok) throw new Error(`fixture DAG failed to compile: ${compiled.error.kind}`);
  const ctx = compiled.value.initialContext;
  return { ...ctx, outputs: new Map([...ctx.outputs, [N("router"), { routed: true }]]) };
};

const reroute = (reviewedNodeId: string, targetNodeId: string) => ({
  type: "human-responded" as const,
  nodeId: N(reviewedNodeId),
  action: { kind: "reroute" as const, targetNodeId: N(targetNodeId) },
});

describe("enrichHumanRespondedEvent", () => {
  it("returns err blaming the reviewed node for an unknown target", () => {
    const result = enrichHumanRespondedEvent(reroute("reviewer", "ghost"), contextWithRouterOutput());

    expect(result.kind).toBe("err");
    if (result.kind === "err") {
      expect(result.nodeId).toBe(N("reviewer"));
      expect(result.error).toMatchObject({
        kind: "node-crash",
        nodeId: N("reviewer"),
        retriability: "non-retriable",
        message: expect.stringContaining("not found in DAG waves"),
      });
    }
  });

  it("blames the upstream node whose predicate throws", () => {
    const result = enrichHumanRespondedEvent(reroute("reviewer", "reviewer"), contextWithRouterOutput());

    expect(result.kind).toBe("err");
    if (result.kind === "err") {
      expect(result.nodeId).toBe(N("reviewer"));
      expect(result.error).toMatchObject({
        kind: "node-crash",
        nodeId: N("router"),
        retriability: "non-retriable",
        message: expect.stringContaining("malformed predicate on node 'router'"),
      });
    }
  });

  it("attaches the reseeded active set when the reroute is valid", () => {
    const result = enrichHumanRespondedEvent(reroute("reviewer", "router"), contextWithRouterOutput());

    expect(result.kind).toBe("ok");
    if (result.kind === "ok" && result.event.type === "human-responded") {
      expect("rerouteActiveSet" in result.event && result.event.rerouteActiveSet.has(N("router"))).toBe(true);
    }
  });
});
