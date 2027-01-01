// mapped-child-pause.test.ts — a mapped child never pauses the run.
//
// A mapped child cannot pause: validation refuses a human gate inside a map's
// child (map-node.test.ts), and at runtime the child runs with no root options,
// so no `onHumanReview` hook and no park predicate. This pins the runtime side
// for a gate that reaches the child anyway, inside a hand-assembled DagDef
// that skipped validation: the gate fails the child closed instead of pausing
// it, the root's hook is never consulted, and the root run ends exactly once.
//
// It also pins the decided semantics for a parkable failure inside the child
// (ADR-0096 amendment, issue #77):
//   - the child never parks; the root consults its park predicate and parks at
//     the map node;
//   - a resume replays every acknowledged child completion of the same
//     execution epoch and re-runs only the failed indices;
//   - when the fan returns a `fan-child-failed` summary, the map node's error
//     is parkable only if the caller's guard accepts every cause (the host's
//     `isReauthorizationRequired` does, and no refusal is attached);
//   - a failed child invocation restarts at its first child node (its per-node
//     outputs are write-only and have no reader, #68).
//
// Every park/resume scenario shares ONE `InMemoryCheckpointer` across its
// slices: the host's Redis checkpointer is the durable read side, and a fresh
// per-slice store would hide the replay that the map node actually performs.

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { InMemoryCheckpointer } from "../checkpoint/checkpointer.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import { runDagStatefulOutcome, type ParkOn } from "../dag-runtime/run-dag-stateful.js";
import type { DagMachineContextPersisted, DagPhase } from "../dag-runtime/types.js";
import { defineDag } from "../executor/index.js";
import { createFetchNode } from "../nodes/fetch.js";
import { withHumanReview } from "../nodes/human-review.js";
import { createMapNode } from "../nodes/map.js";
import { RecordingObserver } from "../observer/observer.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import type { DagDef } from "../types/dag.js";
import type { AuthorityUnavailableError } from "../types/authority-unavailable.js";
import type { FrameworkError } from "../types/errors.js";
import { DAG_INPUT } from "../types/ids.js";
import { mapIndex, type MapIndex } from "../types/map-index.js";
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

/** A validated root fanning over `child`, at the authored child concurrency when one is given. */
const mapRoot = (child: DagDef, childConcurrency?: number): DagDef => {
  const fan = createMapNode({
    id: "fan", inputSchema: z.object({ items: z.array(z.number()) }), outputSchema: z.array(z.number()),
    widthFrom: "items", maxWidth: 8, child, childOutputSchema: z.number(), reduce: (values) => ok([...values]),
    ...(childConcurrency === undefined ? {} : { childConcurrency }),
  });
  return defineDag({ id: "root", nodes: { fan }, edges: [{ from: DAG_INPUT, to: "fan" }], outputNodeId: "fan" });
};

/**
 * A root fanning over a one-node child. The failure predicate is consulted
 * before each child run, with the items run in earlier slices; a true answer
 * returns the parkable `failure` instead of `item * 2`.
 */
const failingChildDag = (
  failure: FrameworkError,
  failWhen: (item: number, priorRuns: readonly number[]) => boolean,
  childConcurrency?: number,
): Readonly<{ dag: DagDef; runs: () => readonly number[] }> => {
  const runs: number[] = [];
  const work = createFetchNode({
    id: "work", inputSchema: z.number(), outputSchema: z.number(),
    fetch: async (n: number) => {
      const fails = failWhen(n, runs);
      runs.push(n);
      return fails ? err(failure) : ok(n * 2);
    },
  });
  const child = defineDag({ id: "child", nodes: { work }, edges: [{ from: DAG_INPUT, to: "work" }], outputNodeId: "work" });
  return { dag: mapRoot(child, childConcurrency), runs: () => [...runs] };
};

/** A root fanning over a two-node child `a → b`; the second node fails when its predicate says so. */
const restartingChildDag = (
  failure: FrameworkError,
  failWhenB: (item: number, priorRuns: readonly string[]) => boolean,
): Readonly<{ dag: DagDef; runs: () => readonly string[] }> => {
  const runs: string[] = [];
  const a = createFetchNode({
    id: "a", inputSchema: z.number(), outputSchema: z.number(),
    fetch: async (n: number) => { runs.push(`a:${n}`); return ok(n); },
  });
  const b = createFetchNode({
    id: "b", inputSchema: z.number(), outputSchema: z.number(),
    fetch: async (n: number) => {
      const fails = failWhenB(n, runs);
      runs.push(`b:${n}`);
      return fails ? err(failure) : ok(n * 2);
    },
  });
  const child = defineDag({
    id: "child", nodes: { a, b },
    edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }], outputNodeId: "b",
  });
  return { dag: mapRoot(child), runs: () => [...runs] };
};

/** A durable job seeded from the compiled root: it survives across run calls. */
const durableJobOf = (dag: DagDef, input: unknown) => {
  const compiled = compileDagToMachine(dag, input);
  if (!compiled.ok) throw new Error("compile failed in test setup");
  return createInMemoryJob<DagPhase, DagMachineContextPersisted>({
    state: compiled.value.initialState,
    context: persistDagContext(compiled.value.initialContext, dag, null),
  });
};

/**
 * The slices of ONE durable run: a shared job and checkpointer, and the same
 * runId across a park and its resume, so the resumed fan replays from the
 * address space the parked slice wrote. A fresh per-slice store or runId is
 * the fixture artifact that hides the replay the map node actually performs.
 */
const parkSlicesOf = <P extends FrameworkError>(
  dag: DagDef,
  input: unknown,
  job: ReturnType<typeof durableJobOf>,
  checkpointer: InMemoryCheckpointer,
  parkOn: ParkOn<P>,
) => {
  const sliceOf = (runId: string) => {
    const observer = new RecordingObserver();
    const ctx = makeNodeContext({ runId, dagId: "root", observer, capabilities: { checkpointer } });
    return { observer, run: () => runDagStatefulOutcome(dag, input, ctx, { jobLike: job, parkOn }) };
  };
  return sliceOf;
};

/** One run's run-start count and its run-end statuses, in order. */
const runTelemetryOf = (observer: RecordingObserver) => ({
  starts: observer.events.filter((e) => e.type === "run-start").length,
  ends: observer.events.flatMap((e) => (e.type === "run-end" ? [e.status] : [])),
});

/** The replay counts every fan reports at start, in emission order. */
const fanStartsOf = (observer: RecordingObserver): number[] =>
  observer.events.flatMap((e) => (e.type === "fan-start" ? [e.replayed] : []));

/** The caller's classification: a re-authorization-required authority failure. */
type Reauthorization = AuthorityUnavailableError & { readonly cause: { readonly kind: "reauthorization-required" } };

/** One indexed child failure, refined to the caller's parkable type. */
type IndexedReauthorization = Readonly<{ index: MapIndex; error: Reauthorization }>;

/** A fan summary whose every cause is re-authorization-required and whose causes carry no refusal. */
type FanReauthorizationSummary = Extract<FrameworkError, { readonly kind: "fan-child-failed" }> & Readonly<{
  readonly primary: IndexedReauthorization;
  readonly causes: Readonly<{
    readonly kind: "secondaries";
    readonly secondary: readonly [IndexedReauthorization, ...IndexedReauthorization[]];
  }>;
}>;

const isReauthorizationRequired = (error: FrameworkError): error is Reauthorization =>
  error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required";

/**
 * The all-causes rule: a `fan-child-failed` summary is parkable only when its
 * primary and every secondary are re-authorization-required and the causes
 * carry no refusal (ADR-0096 amendment, #77).
 */
const isEveryCauseReauthorizationRequired = (error: FrameworkError): error is FanReauthorizationSummary =>
  error.kind === "fan-child-failed" &&
  error.causes.kind === "secondaries" &&
  isReauthorizationRequired(error.primary.error) &&
  error.causes.secondary.every((secondary) => isReauthorizationRequired(secondary.error));

/** The failure a refused delegated child names: exactly what the root's guard accepts. */
const refused: Reauthorization = {
  kind: "authority-unavailable",
  scope: "graph:mail.send",
  agentClientId: "agent-mapped",
  cause: { kind: "reauthorization-required", reason: "refused" },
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
    const dag = gatedChildDag();
    const result = await runDagStatefulOutcome(dag, { items: [1] }, ctx, {
      jobLike: durableJobOf(dag, { items: [1] }),
      onHumanReview: async () => {
        hookCalls += 1;
        return { kind: "pending" };
      },
    });

    expect(hookCalls).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "retry-exhausted", nodeId: N("work"), attempts: 1, rootErrorKind: "node-crash" },
    });
    const lastError = !result.ok && result.error.kind === "retry-exhausted" ? result.error.lastError : "";
    expect(lastError).toContain("awaiting-human: no onHumanReview hook supplied");
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });

  it("a parkable failure in a mapped child parks at the map node; the resume replays acknowledged children and re-runs only the failed index", async () => {
    // The child's node is refused re-authorization once. The child runs with
    // no park predicate, so it never enters a parked phase it could not
    // resume; it fails, and the failure reaches the root as the map node's.
    // Only the ROOT consults its predicate, which parks the run at the map
    // node. The shared checkpointer is the host's durable read side: on the
    // resumed slice the fan replays the two acknowledged children, so only the
    // failed index runs again.
    const consulted: FrameworkError[] = [];
    const parkOn = (error: FrameworkError): error is Reauthorization => {
      consulted.push(error);
      return isReauthorizationRequired(error);
    };
    const { dag, runs } = failingChildDag(refused, (n, prior) => n === 3 && !prior.includes(3));
    const job = durableJobOf(dag, { items: [1, 2, 3] });
    const sliceOf = parkSlicesOf(dag, { items: [1, 2, 3] }, job, new InMemoryCheckpointer(), parkOn);

    const first = sliceOf("mapped-child-park");
    expect(await first.run()).toEqual({ ok: true, value: { kind: "parked", nodeId: N("fan"), error: refused } });
    expect<unknown>(job.data.state).toEqual({ kind: "parked", wave: 0, nodeId: N("fan"), error: refused });
    expect(runs()).toEqual([1, 2, 3]);
    expect(fanStartsOf(first.observer)).toEqual([0]);
    // Consulted twice, both by the root: once by the wave's park decision and
    // once by the parked terminal's re-check. A predicate threaded into the
    // child would add the child wave's own consultation (and park the child).
    expect(consulted).toEqual([refused, refused]);
    expect(runTelemetryOf(first.observer)).toEqual({ starts: 1, ends: [] });

    // The host resumes the SAME run: the fan replays from that run's
    // checkpointer. A new runId would name an empty address space, which is
    // the fixture artifact this test exists to avoid.
    const resumed = sliceOf("mapped-child-park");
    expect(await resumed.run()).toEqual({ ok: true, value: { kind: "completed", output: [2, 4, 6] } });
    expect(runs()).toEqual([1, 2, 3, 3]);
    expect(fanStartsOf(resumed.observer)).toEqual([2]);
    expect(consulted).toEqual([refused, refused]);
    expect(runTelemetryOf(resumed.observer)).toEqual({ starts: 1, ends: ["ok"] });
  });

  it("a parkable failure inside a two-node child restarts that child at its first node; the resume still replays the other indices", async () => {
    const consulted: FrameworkError[] = [];
    const parkOn = (error: FrameworkError): error is Reauthorization => {
      consulted.push(error);
      return isReauthorizationRequired(error);
    };
    const { dag, runs } = restartingChildDag(refused, (n, prior) => n === 3 && !prior.includes("b:3"));
    const job = durableJobOf(dag, { items: [1, 2, 3] });
    const sliceOf = parkSlicesOf(dag, { items: [1, 2, 3] }, job, new InMemoryCheckpointer(), parkOn);

    const first = sliceOf("mapped-child-restart");
    expect(await first.run()).toEqual({ ok: true, value: { kind: "parked", nodeId: N("fan"), error: refused } });
    expect(runs()).toEqual(["a:1", "b:1", "a:2", "b:2", "a:3", "b:3"]);

    const resumed = sliceOf("mapped-child-restart");
    expect(await resumed.run()).toEqual({ ok: true, value: { kind: "completed", output: [2, 4, 6] } });
    // The acknowledged indices replay; the failed index re-runs from `a`, not
    // from `b`. Child-level resume is #68's territory (its per-node writes are
    // write-only, with no reader).
    expect(runs()).toEqual(["a:1", "b:1", "a:2", "b:2", "a:3", "b:3", "a:3", "b:3"]);
    expect(fanStartsOf(resumed.observer)).toEqual([2]);
    expect(consulted).toHaveLength(2);
  });

  it("a fan summary with several parkable child failures parks at the map node when the guard accepts every cause", async () => {
    // With childConcurrency 4 both failing children are observed in one drain,
    // so the fan returns `fan-child-failed` instead of one bare error. The
    // all-causes guard is the host guard's analogue; the parked error keeps
    // every index and error, so a caller still sees which children failed.
    const consulted: FrameworkError[] = [];
    const parkOn = (error: FrameworkError): error is Reauthorization | FanReauthorizationSummary => {
      consulted.push(error);
      return isReauthorizationRequired(error) || isEveryCauseReauthorizationRequired(error);
    };
    const { dag, runs } = failingChildDag(
      refused,
      (n, prior) => (n === 2 || n === 4) && !prior.includes(n),
      4,
    );
    const job = durableJobOf(dag, { items: [1, 2, 3, 4] });
    const sliceOf = parkSlicesOf(dag, { items: [1, 2, 3, 4] }, job, new InMemoryCheckpointer(), parkOn);

    const first = sliceOf("mapped-child-summary");
    const parked = await first.run();
    expect(parked.ok).toBe(true);
    if (!parked.ok || parked.value.kind !== "parked") throw new Error("fixture: expected a park");
    const summary = parked.value.error;
    expect(summary.kind).toBe("fan-child-failed");
    if (summary.kind !== "fan-child-failed") throw new Error("fixture: expected the fan summary");
    expect(summary.primary).toEqual({ index: mapIndex(1), error: refused });
    expect(summary.causes).toEqual({ kind: "secondaries", secondary: [{ index: mapIndex(3), error: refused }] });
    expect([...runs()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(fanStartsOf(first.observer)).toEqual([0]);
    expect(consulted).toHaveLength(2);
    expect(runTelemetryOf(first.observer)).toEqual({ starts: 1, ends: [] });

    const resumed = sliceOf("mapped-child-summary");
    expect(await resumed.run()).toEqual({ ok: true, value: { kind: "completed", output: [2, 4, 6, 8] } });
    expect([...runs()].sort((a, b) => a - b)).toEqual([1, 2, 2, 3, 4, 4]);
    expect(fanStartsOf(resumed.observer)).toEqual([2]);
    expect(consulted).toHaveLength(2);
    expect(runTelemetryOf(resumed.observer)).toEqual({ starts: 1, ends: ["ok"] });
  });

  it("the same fan summary fails the run under a bare-only guard: a summary is not parkable while any cause might be hard", async () => {
    // The guard that accepts only the bare `authority-unavailable` error
    // rejects the wrapper. This is what the host did before the all-causes
    // rule: a multi-child re-authorization failure failed the run instead of
    // parking it, and the initiator had to start over.
    const consulted: FrameworkError[] = [];
    const parkOn = (error: FrameworkError): error is Reauthorization => {
      consulted.push(error);
      return isReauthorizationRequired(error);
    };
    const { dag, runs } = failingChildDag(
      refused,
      (n, prior) => (n === 2 || n === 4) && !prior.includes(n),
      4,
    );
    const job = durableJobOf(dag, { items: [1, 2, 3, 4] });
    const observer = new RecordingObserver();
    const ctx = makeNodeContext({
      runId: "mapped-child-summary-refused", dagId: "root", observer,
      capabilities: { checkpointer: new InMemoryCheckpointer() },
    });

    const failed = await runDagStatefulOutcome(dag, { items: [1, 2, 3, 4] }, ctx, { jobLike: job, parkOn });
    expect(failed.ok).toBe(false);
    if (failed.ok || failed.error.kind !== "fan-child-failed") throw new Error("fixture: expected fan-child-failed");
    expect(failed.error.primary.error).toEqual(refused);
    expect([...runs()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    // Only the wave consulted; a failed run has no parked terminal to re-check.
    expect(consulted).toHaveLength(1);
    expect(runTelemetryOf(observer)).toEqual({ starts: 1, ends: ["error"] });
  });
});
