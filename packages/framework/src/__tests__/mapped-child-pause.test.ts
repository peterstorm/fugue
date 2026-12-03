// mapped-child-pause.test.ts — a mapped child never pauses the run.
//
// A mapped child cannot pause: validation refuses a human gate inside a map's
// child (map-node.test.ts), and at runtime the child runs with no root options,
// so no `onHumanReview` hook and no park predicate. This pins the runtime side
// for a gate that reaches the child anyway, inside a hand-assembled DagDef
// that skipped validation: the gate fails the child closed instead of pausing
// it, the root's hook is never consulted, and the root run ends exactly once.

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { InMemoryCheckpointer } from "../checkpoint/checkpointer.js";
import { runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { defineDag } from "../executor/index.js";
import { createFetchNode } from "../nodes/fetch.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createMapNode } from "../nodes/map.js";
import { RecordingObserver } from "../observer/observer.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import type { DagDef } from "../types/dag.js";
import { DAG_INPUT } from "../types/ids.js";
import { ok } from "../types/result.js";
import { N } from "./_id-helpers.js";

/** A validated root fanning over a one-node child, then the child's node given a human gate after validation. */
const gatedChildDag = (): DagDef => {
  const work = createFetchNode({
    id: "work", inputSchema: z.number(), outputSchema: z.number(), fetch: async (n) => ok(n * 2),
  });
  const child = defineDag({ id: "child", nodes: { work }, edges: [{ from: DAG_INPUT, to: "work" }], outputNodeId: "work" });
  const fan = createMapNode({
    id: "fan", inputSchema: z.object({ items: z.array(z.number()) }), outputSchema: z.array(z.number()),
    widthFrom: "items", maxWidth: 4, child, childOutputSchema: z.number(), reduce: (values) => ok([...values]),
  });
  const root = defineDag({ id: "root", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
  const map = root.nodes[0];
  if (map?.kind !== "map") throw new Error("fixture: expected the map node");
  const gated: DagDef = {
    ...map.mapping.child,
    nodes: map.mapping.child.nodes.map((node) => withHumanReview(node, { prompt: "Approve?" })),
  };
  return { ...root, nodes: [{ ...map, mapping: { ...map.mapping, child: gated } }] };
};

describe("a mapped child never pauses the run", () => {
  it("a gate smuggled into the child fails it closed: the root's pending hook is never consulted, nothing suspends, and the run ends once", async () => {
    const observer = new RecordingObserver();
    let hookCalls = 0;
    const ctx = makeNodeContext({
      runId: "mapped-child-pause", dagId: "root", observer,
      capabilities: { checkpointer: new InMemoryCheckpointer() },
    });

    // The resumable entry, whose own gates WOULD suspend on this hook.
    const result = await runDagStatefulOutcome(gatedChildDag(), { items: [1] }, ctx, {
      onHumanReview: async () => {
        hookCalls += 1;
        return { kind: "pending" };
      },
    });

    expect(hookCalls).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "retry-exhausted", nodeId: N("fan"), rootErrorKind: "node-crash" },
    });
    const lastError = !result.ok && result.error.kind === "retry-exhausted" ? result.error.lastError : "";
    expect(lastError).toContain("awaiting-human: no onHumanReview hook supplied");
    expect(observer.events.filter((e) => e.type === "run-start")).toHaveLength(1);
    expect(observer.events.flatMap((e) => (e.type === "run-end" ? [e.status] : []))).toEqual(["error"]);
  });
});
