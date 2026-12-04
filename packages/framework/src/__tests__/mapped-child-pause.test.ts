// mapped-child-pause.test.ts — a mapped child never pauses the run.
//
// A mapped child cannot pause: validation refuses a human gate inside a map's
// child (map-node.test.ts), and at runtime the child runs with no root options,
// so no `onHumanReview` hook and no park predicate. This pins the runtime side
// for a gate that reaches the child anyway, inside a hand-assembled DagDef
// that skipped validation: the gate fails the child closed instead of pausing
// it, the root's hook is never consulted, and the root run ends exactly once.
// It also pins a parkable failure inside the child: the child never parks;
// only the root consults its park predicate, at the map node.

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { InMemoryCheckpointer } from "../checkpoint/checkpointer.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import { runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import type { DagMachineContextPersisted, DagPhase } from "../dag-runtime/types.js";
import { defineDag } from "../executor/index.js";
import { createFetchNode } from "../nodes/fetch.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createMapNode } from "../nodes/map.js";
import { RecordingObserver } from "../observer/observer.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import type { DagDef } from "../types/dag.js";
import type { AuthorityUnavailableError, FrameworkError } from "../types/errors.js";
import { DAG_INPUT } from "../types/ids.js";
import { err, ok } from "../types/result.js";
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

/** The caller's classification: a re-authorization-required authority failure. */
type Reauthorization = AuthorityUnavailableError & { readonly cause: { readonly kind: "reauthorization-required" } };

const isReauthorization = (error: FrameworkError): error is Reauthorization =>
  error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required";

/** A validated root fanning over a one-node child whose node fails with the given failure on its first run only. */
const failingChildDag = (failure: FrameworkError) => {
  let runs = 0;
  const work = createFetchNode({
    id: "work", inputSchema: z.number(), outputSchema: z.number(),
    fetch: async (n: number) => {
      runs += 1;
      return runs === 1 ? err(failure) : ok(n * 2);
    },
  });
  const child = defineDag({ id: "child", nodes: { work }, edges: [{ from: DAG_INPUT, to: "work" }], outputNodeId: "work" });
  const fan = createMapNode({
    id: "fan", inputSchema: z.object({ items: z.array(z.number()) }), outputSchema: z.array(z.number()),
    widthFrom: "items", maxWidth: 4, child, childOutputSchema: z.number(), reduce: (values) => ok([...values]),
  });
  const dag = defineDag({ id: "root", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
  return { dag, childRuns: () => runs };
};

/** A durable job seeded from the compiled root: it survives across run calls. */
const durableJobOf = (dag: DagDef, input: unknown) => {
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) throw new Error("compile failed in test setup");
  return createInMemoryJob<DagPhase, DagMachineContextPersisted>({
    state: compiled.value.initialState,
    context: persistDagContext(compiled.value.initialContext, dag),
  });
};

/** One run's run-start count and its run-end statuses, in order. */
const runTelemetryOf = (observer: RecordingObserver) => ({
  starts: observer.events.filter((e) => e.type === "run-start").length,
  ends: observer.events.flatMap((e) => (e.type === "run-end" ? [e.status] : [])),
});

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
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });

  it("a parkable failure in a mapped child never parks the child: the root parks at the map node and resumes it", async () => {
    // The child's node is refused re-authorization once: exactly the failure
    // the root's park predicate accepts. The child runs with no park
    // predicate, so it never enters a parked phase it could not resume or
    // surface; it fails, and the failure reaches the root as the map node's
    // own. Only the ROOT consults its predicate, which parks the run at the
    // map node: a phase the root resumes by re-running the map.
    const refused: Reauthorization = {
      kind: "authority-unavailable",
      scope: "graph:mail.send",
      agentClientId: "agent-mapped",
      cause: { kind: "reauthorization-required", reason: "refused" },
    };
    const consulted: FrameworkError[] = [];
    const parkOn = (error: FrameworkError): error is Reauthorization => {
      consulted.push(error);
      return isReauthorization(error);
    };
    const { dag, childRuns } = failingChildDag(refused);
    const job = durableJobOf(dag, { items: [1] });
    const sliceOf = (runId: string) => {
      const observer = new RecordingObserver();
      const ctx = makeNodeContext({
        runId, dagId: "root", observer,
        capabilities: { checkpointer: new InMemoryCheckpointer() },
      });
      return { observer, run: () => runDagStatefulOutcome(dag, { items: [1] }, ctx, { jobLike: job, parkOn }) };
    };

    const first = sliceOf("mapped-child-park");
    expect(await first.run()).toEqual({ ok: true, value: { kind: "parked", nodeId: N("fan"), error: refused } });
    expect(job.data.state).toEqual({ kind: "parked", wave: 0, nodeId: N("fan"), error: refused });
    // Consulted twice, both by the root: once by the wave's park decision and
    // once by the parked terminal's re-check. A predicate threaded into the
    // child would add the child wave's own consultation (and park the child).
    expect(consulted).toEqual([refused, refused]);
    // A pause, not an end.
    expect(runTelemetryOf(first.observer)).toEqual({ starts: 1, ends: [] });

    const resumed = sliceOf("mapped-child-park-resume");
    expect(await resumed.run()).toEqual({ ok: true, value: { kind: "completed", output: [2] } });
    expect(childRuns()).toBe(2);
    expect(runTelemetryOf(resumed.observer)).toEqual({ starts: 1, ends: ["ok"] });
  });
});
