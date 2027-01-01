// Focused coverage for issue #233: approve-with-edit routing, gate fast-fail,
// non-retriable wave siblings, and deterministic retry classification.

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { InMemoryCache } from "../cache/cache.js";
import { RedisCache } from "../cache/redis-cache.js";
import {
  behaviourManifest,
  diffBehaviour,
  parseBehaviourManifest,
  resumeContractHash,
} from "../checkpoint/behaviour-manifest.js";
import { emitRoutingDecisions } from "../dag-runtime/route-emission.js";
import { InMemoryFreshnessIndex } from "../dag-runtime/freshness-check.js";
import { handleHumanResponse } from "../dag-runtime/human-resolution.js";
import { handleHookCrash, handleNodeFailed } from "../dag-runtime/retry-policy.js";
import { waveFailureVerdict } from "../dag-runtime/park-verdict.js";
import type { PostWaveContext } from "../dag-runtime/post-wave-context.js";
import type { DagMachineContext, DagPhase } from "../dag-runtime/types.js";
import { defineDag, runDag } from "../executor/index.js";
import { RecordingObserver } from "../observer/observer.js";
import { testContext, testNodeContext } from "./_context-factories.js";
import { D, N, R, nodeMap } from "./_id-helpers.js";
import { confidence } from "../types/confidence.js";
import type { EdgeDef } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../types/eval-judge.js";
import { retriabilityOf, type FrameworkError } from "../types/errors.js";
import { DAG_INPUT } from "../types/ids.js";
import type { NodeDef } from "../types/node.js";
import { nonEmptyString } from "../types/non-empty-string.js";
import { ok } from "../types/result.js";

const makeNode = (id: string, overrides: Partial<NodeDef<unknown, unknown>> = {}): NodeDef<unknown, unknown> => ({
  id: N(id),
  kind: "transform",
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  requires: [],
  sideEffects: { kind: "none" },
  confidence: { mode: "none" },
  run: async () => ok("out"),
  ...overrides,
});

const transient = (nodeId: string, message: string): FrameworkError => ({
  kind: "transient",
  nodeId: N(nodeId),
  message,
});

const validation = (nodeId: string, message: string): FrameworkError => ({
  kind: "validation",
  nodeId: N(nodeId),
  message,
});

const contradictory = (v: unknown): boolean => (v as { readonly label?: string }).label === "yes";

const routedDag = (
  classifierOverrides: Partial<NodeDef<unknown, unknown>>,
  onYes: () => void,
  onNo: () => void,
): ReturnType<typeof defineDag> => defineDag({
  id: "edit-routing",
  nodes: {
    classifier: makeNode("classifier", {
      humanReview: { prompt: nonEmptyString("Edit?") },
      outputSchema: z.object({ label: z.enum(["yes", "no"]) }),
      run: async () => ok({ label: "yes" }),
      ...classifierOverrides,
    }),
    yes: makeNode("yes", { outputSchema: z.string(), run: async () => { onYes(); return ok("Y"); } }),
    no: makeNode("no", { outputSchema: z.string(), run: async () => { onNo(); return ok("N"); } }),
  },
  edges: [
    { from: DAG_INPUT, to: "classifier" },
    { from: "classifier", to: "yes", when: { label: "yes", version: 1, check: contradictory } },
    { from: "classifier", to: "no", kind: "default" },
  ],
});

describe("approve-with-edit re-evaluates routing (issue #233.1)", () => {
  it("executes the branch the edited output chooses, not the rejected branch", async () => {
    let yesCalls = 0;
    let noCalls = 0;
    const dag = routedDag({}, () => { yesCalls += 1; }, () => { noCalls += 1; });
    const result = await runDag(dag, null, testNodeContext(), {
      suppressRoutingWarnings: true,
      onHumanReview: async () => ({ kind: "approve-with-edit", newOutput: { label: "no" } }),
    });
    expect(result).toEqual(ok("N"));
    expect(yesCalls).toBe(0);
    expect(noCalls).toBe(1);
  });

  it("re-extracts confidence from the edited output and applies the edge's minConfidence", async () => {
    let yesCalls = 0;
    let noCalls = 0;
    const dag = defineDag({
      id: "edit-confidence",
      nodes: {
        classifier: makeNode("classifier", {
          humanReview: { prompt: nonEmptyString("Edit?") },
          outputSchema: z.object({ label: z.enum(["yes", "no"]), confidence: z.enum(["high", "low"]) }),
          confidence: {
            mode: "value",
            extract: (v: unknown) => confidence((v as { readonly confidence: "high" | "low" }).confidence, "heuristic"),
          },
          run: async () => ok({ label: "yes", confidence: "high" }),
        }),
        yes: makeNode("yes", { outputSchema: z.string(), run: async () => { yesCalls += 1; return ok("Y"); } }),
        no: makeNode("no", { outputSchema: z.string(), run: async () => { noCalls += 1; return ok("N"); } }),
      },
      edges: [
        { from: DAG_INPUT, to: "classifier" },
        {
          from: "classifier",
          to: "yes",
          when: { label: "yes-high", version: 1, check: contradictory, minConfidence: "high" },
        },
        { from: "classifier", to: "no", kind: "default" },
      ],
    });
    const result = await runDag(dag, null, testNodeContext(), {
      suppressRoutingWarnings: true,
      onHumanReview: async () => ({
        kind: "approve-with-edit",
        newOutput: { label: "yes", confidence: "low" },
      }),
    });
    expect(result).toEqual(ok("N"));
    expect(yesCalls).toBe(0);
    expect(noCalls).toBe(1);
  });

  it("fails fast with a non-retriable node-crash when confidence.extract throws on the edit", async () => {
    let hookCalls = 0;
    const dag = defineDag({
      id: "edit-extract-throws",
      nodes: {
        classifier: makeNode("classifier", {
          humanReview: { prompt: nonEmptyString("Edit?") },
          outputSchema: z.object({ label: z.enum(["yes", "no"]), confidence: z.enum(["high", "low"]) }),
          confidence: {
            mode: "value",
            extract: (v: unknown) => {
              if ((v as { readonly confidence: string }).confidence === "low") throw new Error("no confidence");
              return confidence("high", "heuristic");
            },
          },
          run: async () => ok({ label: "yes", confidence: "high" }),
        }),
        yes: makeNode("yes", { outputSchema: z.string(), run: async () => ok("Y") }),
        no: makeNode("no", { outputSchema: z.string(), run: async () => ok("N") }),
      },
      edges: [
        { from: DAG_INPUT, to: "classifier" },
        { from: "classifier", to: "yes", when: { label: "yes", version: 1, check: contradictory } },
        { from: "classifier", to: "no", kind: "default" },
      ],
      defaultRetryLimit: 3,
    });
    const result = await runDag(dag, null, testNodeContext(), {
      suppressRoutingWarnings: true,
      onHumanReview: async () => {
        hookCalls += 1;
        return { kind: "approve-with-edit", newOutput: { label: "yes", confidence: "low" } };
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        kind: "node-crash",
        nodeId: N("classifier"),
        retriability: "non-retriable",
        message: expect.stringContaining("confidence.extract failed"),
      });
    }
    expect(hookCalls).toBe(1);
  });
});

describe("deterministic gate errors fast-fail without retries (issue #233.2)", () => {
  it.each<readonly [string, FrameworkError]>([
    ["validation", validation("a", "invalid edit")],
    ["invalid reroute", { kind: "invalid-reroute", targetNodeId: N("ghost"), message: "no target" }],
    ["non-retriable crash", { kind: "node-crash", nodeId: N("a"), retriability: "non-retriable", message: "outdated output" }],
    ["malformed predicate", { kind: "predicate-malformed", nodeId: N("a"), message: "bad predicate" }],
  ])("handleHookCrash returns %s unchanged and spends no budget", (_label, error) => {
    const ctx = testContext({ retry: { defaultRetryLimit: 3 } });
    const result = handleHookCrash(N("a"), "output", nonEmptyString("prompt"), error, ctx);
    expect(result.state).toEqual({ kind: "failed", error });
    expect(result.context).toBe(ctx);
    expect(result.context.retries.size).toBe(0);
  });
});

describe("wave and fan failures surface deterministic errors (issue #233.3)", () => {
  it("picks a later non-retriable sibling over an earlier retriable one", () => {
    const failures = [
      { nodeId: N("a"), error: transient("a", "retry me") },
      { nodeId: N("b"), error: validation("b", "bad output") },
    ] as const;
    const verdict = waveFailureVerdict(failures, undefined);
    expect(verdict.kind).toBe("fail");
    if (verdict.kind === "fail") {
      expect(verdict.primary.nodeId).toBe(N("b"));
      expect(verdict.primary.error).toEqual(failures[1].error);
      expect(verdict.coFailedNodeIds).toEqual([N("a")]);
    }
  });

  it("fails with retry-exhausted for a co-failed sibling without its own retry slot", () => {
    const ctx = testContext({
      retry: { defaultRetryLimit: 2, retryLimits: { a: 2, b: 0 } },
    });
    const primary = transient("a", "A failed");
    const sibling = { kind: "node-crash" as const, nodeId: N("b"), message: "B failed", retriability: "retriable" as const };
    const result = handleNodeFailed(0, N("a"), primary, ctx, undefined, [N("b")], [{ nodeId: N("b"), error: sibling }]);
    expect(result.state).toMatchObject({
      kind: "failed",
      error: {
        kind: "retry-exhausted",
        nodeId: N("b"),
        attempts: 1,
        rootErrorKind: "node-crash",
        lastError: "B failed",
      },
    });
  });

  it("retries the primary and charges one slot to a sibling that still has budget", () => {
    const ctx = testContext({
      retry: { defaultRetryLimit: 2, retryLimits: { a: 2, b: 2 } },
    });
    const result = handleNodeFailed(
      0, N("a"), transient("a", "A failed"), ctx, undefined, [N("b")],
      [{ nodeId: N("b"), error: transient("b", "B failed") }],
    );
    expect(result.state).toMatchObject({ kind: "retrying", nodeId: N("a"), attempt: 1 });
    expect(result.context.retries).toEqual(nodeMap([["a", 1], ["b", 1]]));
  });

  it("fails with the primary validation error rather than retrying a deterministic sibling", () => {
    const ctx = testContext({ retry: { defaultRetryLimit: 2, retryLimits: { a: 2, b: 2 } } });
    const error = validation("b", "bad output");
    const result = handleNodeFailed(
      0, N("b"), error, ctx, undefined, [N("a")],
      [{ nodeId: N("a"), error: transient("a", "retry me") }],
    );
    expect(result.state).toEqual({ kind: "failed", error });
    expect(result.context.retries.size).toBe(0);
  });

  it("classifies a fan summary as non-retriable when any child failure is non-retriable", () => {
    const primary = { index: 0 as never, error: transient("child", "retry me") };
    const secondary = { index: 1 as never, error: validation("child", "bad output") };
    const error: FrameworkError = {
      kind: "fan-child-failed",
      nodeId: N("fan"),
      primary,
      causes: { kind: "secondaries", secondary: [secondary] },
    };
    expect(retriabilityOf(error)).toBe("non-retriable");
  });
});

describe("cache serialization errors are permanent (issue #233.4)", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;

  for (const [label, cache] of [
    ["in-memory", new InMemoryCache()],
    ["Redis", new RedisCache({} as never)],
  ] as const) {
    it(`${label} cache marks a serialization failure permanent and non-retriable`, async () => {
      const result = await cache.set("key", cyclic, 60);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("cache-error");
        if (result.error.kind === "cache-error") {
          expect(result.error.failureClass).toBe("permanent");
        }
        expect(retriabilityOf(result.error)).toBe("non-retriable");
      }
    });
  }
});

describe("reroute state and confidence pruning (issue #233.5)", () => {
  const high = confidence("high", "heuristic");
  const low = confidence("low", "heuristic");

  it("prunes confidence from the target wave onward and forces the target active", () => {
    const ctx = testContext({
      topology: { waves: [[N("a")], [N("b")], [N("c")]] },
      routing: { confidenceByNode: nodeMap([["a", high], ["b", high], ["c", low]]) },
    });
    const phase: Extract<DagPhase, { kind: "awaiting-human" }> = {
      kind: "awaiting-human",
      nodeId: N("c"),
      output: "c",
      prompt: nonEmptyString("Go?"),
      pendingReviews: [],
      wave: 2,
    };
    const result = handleHumanResponse(phase, { kind: "reroute", targetNodeId: N("b") }, ctx, new Set());
    expect(result.state).toEqual({ kind: "running", wave: 1 });
    expect([...result.context.confidenceByNode.keys()]).toEqual([N("a")]);
    expect(result.context.activeNodeIds.has(N("b"))).toBe(true);
  });

  it("runs a reroute target that was pruned by the earlier routing decision", async () => {
    let noCalls = 0;
    const dag = defineDag({
      id: "reroute-pruned",
      nodes: {
        router: makeNode("router", { outputSchema: z.object({ label: z.enum(["yes", "no"]) }), run: async () => ok({ label: "yes" }) }),
        yes: makeNode("yes", { outputSchema: z.string(), run: async () => ok("Y") }),
        no: makeNode("no", { outputSchema: z.string(), run: async () => { noCalls += 1; return ok("N"); } }),
        review: makeNode("review", { humanReview: { prompt: nonEmptyString("Review") }, outputSchema: z.string(), run: async () => ok("R") }),
      },
      edges: [
        { from: DAG_INPUT, to: "router" },
        { from: "router", to: "yes", when: { label: "yes", version: 1, check: contradictory } },
        { from: "router", to: "no", kind: "default" },
        { from: "yes", to: "review" },
        { from: "no", to: "review" },
      ],
      outputNodeId: "review",
    });
    let reviews = 0;
    const result = await runDag(dag, null, testNodeContext(), {
      suppressRoutingWarnings: true,
      onHumanReview: async () => {
        reviews += 1;
        return reviews === 1 ? { kind: "reroute", targetNodeId: N("no") } : { kind: "approve" };
      },
    });
    expect(result).toEqual(ok("R"));
    expect(noCalls).toBe(1);
  });

  it("ignores the resume checkpoint for nodes after a reroute (executionEpoch > 0)", async () => {
    let reviewCalls = 0;
    let bCalls = 0;
    const dag = defineDag({
      id: "epoch-checkpoint",
      nodes: {
        a: makeNode("a", { run: async () => ok("a-1") }),
        gate: makeNode("gate", { humanReview: { prompt: nonEmptyString("Go?") }, run: async () => ok("gate") }),
        b: makeNode("b", { run: async () => { bCalls += 1; return ok("fresh"); } }),
      },
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "gate" }, { from: "gate", to: "b" }],
      outputNodeId: "b",
    });
    const ctx = testNodeContext({ runId: R("epoch-checkpoint") });
    const result = await runDag(dag, null, ctx, {
      suppressRoutingWarnings: true,
      resume: { runId: "epoch-checkpoint", checkpoint: new Map([["b", "stale"]]) },
      onHumanReview: async () => {
        reviewCalls += 1;
        return reviewCalls === 1 ? { kind: "reroute", targetNodeId: N("a") } : { kind: "approve" };
      },
    });
    expect(result).toEqual(ok("fresh"));
    expect(bCalls).toBe(1);
  });
});

describe("observation and manifest fixes for issue #233", () => {
  const node = (id: string) => makeNode(id);
  const ctxOf = (
    observer: RecordingObserver,
    waveNodeIds: readonly ReturnType<typeof N>[],
    outgoing: ReadonlyArray<readonly [ReturnType<typeof N>, readonly EdgeDef[]]>,
    active: ReadonlyArray<ReturnType<typeof N>>,
    unconditionalAdj: ReadonlyMap<ReturnType<typeof N>, readonly ReturnType<typeof N>[]>,
  ): PostWaveContext => {
    const nodeMap = new Map(waveNodeIds.map((id) => [id, node(String(id))] as const));
    return {
      waveNodeIds: [...waveNodeIds],
      nodeMap,
      nodeCtx: testNodeContext({ observer }) as unknown as PostWaveContext["nodeCtx"],
      machineCtx: {
        outgoingByNode: new Map(outgoing),
        activeNodeIds: new Set(active),
        unconditionalAdj,
      } as unknown as DagMachineContext,
      dagId: D("d1"),
      nowFn: Date.now,
      freshnessIndex: new InMemoryFreshnessIndex(),
    };
  };
  const cond = (from: string, to: string, check: (v: unknown) => boolean): EdgeDef => ({
    from: N(from),
    to: N(to),
    kind: "conditional",
    when: { label: "pred", version: 1, check },
  });
  const def = (from: string, to: string): EdgeDef => ({ from: N(from), to: N(to), kind: "default" });

  it("does not emit node-pruned for a target that another path keeps active", () => {
    const observer = new RecordingObserver();
    const context = ctxOf(
      observer,
      [N("a")],
      [[N("a"), [cond("a", "x", () => false), def("a", "y")]]] as const,
      [N("a"), N("x")],
      new Map([[N("x"), []]]),
    );
    const result = emitRoutingDecisions(context, new Map([[N("a"), { value: 1 }]]));
    expect(result.earlyFailure).toBeUndefined();
    expect(observer.events.filter((event) => event.type === "node-pruned")).toEqual([]);
  });

  it("emits node-pruned once for a target pruned by two routers", () => {
    const observer = new RecordingObserver();
    const context = ctxOf(
      observer,
      [N("a"), N("b")],
      [
        [N("a"), [cond("a", "x", () => false), def("a", "y")]],
        [N("b"), [cond("b", "x", () => false), def("b", "z")]],
      ] as const,
      [N("a"), N("b")],
      new Map(),
    );
    emitRoutingDecisions(context, new Map([[N("a"), { value: 1 }], [N("b"), { value: 2 }]]));
    const pruned = observer.events.filter((event) => event.type === "node-pruned");
    expect(pruned.map((event) => event.nodeId)).toEqual([N("x")]);
  });

  const judgeDag = (criteria: readonly string[]): ReturnType<typeof defineDag> => {
    const judge: EvalJudgeNodeDef = {
      id: N("judge"),
      kind: "eval-judge",
      config: { id: "judge", criteria },
      run: async () => ({ outcome: "passed", score: 1, criteriaScores: {}, failedCriteria: [], reason: "ok" }),
    };
    return defineDag({
      id: "judged",
      nodes: { a: makeNode("a") },
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
      evalJudges: [judge],
    });
  };

  it("records eval judge configuration changes without refusing the resume", () => {
    const before = behaviourManifest(judgeDag(["accuracy"]), null);
    const after = behaviourManifest(judgeDag(["accuracy", "tone"]), null);
    const diff = diffBehaviour(before, after);
    expect(diff.refused).toEqual([]);
    expect(diff.recorded).toHaveLength(1);
    expect(diff.recorded[0]).toMatchObject({ nodeId: N("judge"), field: "evalJudge" });
    expect(resumeContractHash(judgeDag(["accuracy"]))).toBe(resumeContractHash(judgeDag(["accuracy", "tone"])));
  });

  it("parses a manifest written before judges were tracked and records a newly added judge", () => {
    const manifest = behaviourManifest(judgeDag(["accuracy"]), null);
    const legacy: Record<string, unknown> = { ...manifest };
    Reflect.deleteProperty(legacy, "evalJudges");
    const parsed = parseBehaviourManifest(legacy);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.value === undefined) throw new Error("expected a parsed manifest");
    expect(parsed.value.evalJudges).toEqual([]);
    const diff = diffBehaviour(parsed.value, manifest);
    expect(diff.refused).toEqual([]);
    expect(diff.recorded).toHaveLength(1);
    expect(diff.recorded[0]).toMatchObject({ nodeId: N("judge"), field: "evalJudge", from: "absent" });
  });
});
