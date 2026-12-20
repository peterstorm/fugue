import { describe, it, expect } from "bun:test";
import { emitRoutingDecisions } from "../dag-runtime/route-emission.js";
import { RecordingObserver } from "../observer/observer.js";
import type { NodeDef, NodeContext } from "../types/node.js";
import type { NodeId } from "../types/ids.js";
import type { EdgeDef } from "../types/dag.js";
import type { DagMachineContext } from "../dag-runtime/types.js";
import type { PostWaveContext } from "../dag-runtime/post-wave-context.js";
import { InMemoryFreshnessIndex } from "../dag-runtime/freshness-check.js";
import { N, R, D } from "./_id-helpers.js";
import { testNodeContext } from "./_context-factories.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeNodeDef = (overrides?: Partial<NodeDef<unknown, unknown>>): NodeDef<unknown, unknown> => ({
  id: N("n"),
  kind: "transform",
  inputSchema: { safeParse: (v: unknown) => ({ success: true, data: v }) } as NodeDef<unknown, unknown>["inputSchema"],
  outputSchema: { safeParse: (v: unknown) => ({ success: true, data: v }) } as NodeDef<unknown, unknown>["outputSchema"],
  requires: [] as const,
  sideEffects: { kind: "none" },
  confidence: { mode: "none" },
  run: async () => ({ ok: true, value: null } as const),
  ...overrides,
});

const makeCtx = (observer: RecordingObserver): NodeContext =>
  testNodeContext({ runId: R("r1"), dagId: D("d1"), observer });

const conditionalEdge = (from: string, to: string, check: (v: unknown) => boolean): EdgeDef => ({
  from: N(from),
  to: N(to),
  kind: "conditional",
  when: { label: "test-pred", version: 1, check },
});

const defaultEdge = (from: string, to: string): EdgeDef => ({
  from: N(from),
  to: N(to),
  kind: "default",
});

const unconditionalEdge = (from: string, to: string): EdgeDef => ({
  from: N(from),
  to: N(to),
  kind: "unconditional",
});

/** Build a PostWaveContext from test parameters. */
const makePostWaveCtx = (
  waveNodeIds: NodeId[],
  nodeMap: Map<NodeId, NodeDef<unknown, unknown>>,
  outgoingByNode: Map<NodeId, readonly EdgeDef[]>,
  observer: RecordingObserver,
): PostWaveContext => ({
  waveNodeIds,
  nodeMap,
  nodeCtx: makeCtx(observer) as unknown as PostWaveContext["nodeCtx"],
  machineCtx: { outgoingByNode } as unknown as DagMachineContext,
  dagId: D("d1"),
  nowFn: Date.now,
  freshnessIndex: new InMemoryFreshnessIndex(),
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("emitRoutingDecisions", () => {
  it("empty waveNodeIds → empty decisions, no earlyFailure", () => {
    const obs = new RecordingObserver();
    const ctx = makePostWaveCtx([], new Map(), new Map(), obs);
    const result = emitRoutingDecisions(ctx, new Map());

    expect(result.decisions.size).toBe(0);
    expect(result.earlyFailure).toBeUndefined();
    expect(obs.events).toHaveLength(0);
  });

  it("node in wave but not in newOutputs → skipped", () => {
    const obs = new RecordingObserver();
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), makeNodeDef()]]),
      new Map([[N("a"), [conditionalEdge("a", "b", () => true), defaultEdge("a", "c")]]]),
      obs,
    );
    const result = emitRoutingDecisions(ctx, new Map()); // a has no output

    expect(result.decisions.size).toBe(0);
    expect(obs.events).toHaveLength(0);
  });

  it("node with only unconditional edges → skipped (no routing needed)", () => {
    const obs = new RecordingObserver();
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), makeNodeDef()]]),
      new Map([[N("a"), [unconditionalEdge("a", "b")]]]),
      obs,
    );
    const result = emitRoutingDecisions(ctx, new Map([[N("a"), { value: 1 }]]));

    expect(result.decisions.size).toBe(0);
    expect(obs.events).toHaveLength(0);
  });

  it("conditional edge matches → decisions has entry, route-decided emitted", () => {
    const obs = new RecordingObserver();
    const edges: EdgeDef[] = [
      conditionalEdge("a", "yes", () => true),
      defaultEdge("a", "no"),
    ];
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), makeNodeDef()]]),
      new Map([[N("a"), edges]]),
      obs,
    );
    const result = emitRoutingDecisions(ctx, new Map([[N("a"), { value: "hi" }]]));

    expect(result.decisions.size).toBe(1);
    expect(result.decisions.has(N("a"))).toBe(true);
    expect(result.earlyFailure).toBeUndefined();

    const routeDecided = obs.events.filter((e) => e.type === "route-decided");
    expect(routeDecided).toHaveLength(1);
    expect((routeDecided[0] as unknown as { chosenTargets: readonly NodeId[] }).chosenTargets).toContain(N("yes"));
  });

  it("pruned targets emit node-pruned events", () => {
    const obs = new RecordingObserver();
    const edges: EdgeDef[] = [
      conditionalEdge("a", "yes", () => true),
      conditionalEdge("a", "no", () => false),
      defaultEdge("a", "fallback"),
    ];
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), makeNodeDef()]]),
      new Map([[N("a"), edges]]),
      obs,
    );
    emitRoutingDecisions(ctx, new Map([[N("a"), { value: "hi" }]]));

    const pruned = obs.events.filter((e) => e.type === "node-pruned");
    expect(pruned.length).toBeGreaterThanOrEqual(1);
    expect((pruned[0] as { nodeId: NodeId }).nodeId).toBe(N("no"));
  });

  it("confidence.extract throws → earlyFailure with node-crash", () => {
    const obs = new RecordingObserver();
    const nodeDef = makeNodeDef({
      confidence: {
        mode: "value",
        extract: () => { throw new Error("bad extractor"); },
      },
    });
    const edges: EdgeDef[] = [
      conditionalEdge("a", "yes", () => true),
      defaultEdge("a", "no"),
    ];
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), nodeDef]]),
      new Map([[N("a"), edges]]),
      obs,
    );
    const result = emitRoutingDecisions(ctx, new Map([[N("a"), { value: 1 }]]));

    expect(result.earlyFailure).toBeDefined();
    expect(result.earlyFailure!.type).toBe("node-failed");
    expect(result.earlyFailure!.error.kind).toBe("node-crash");

    const nodeErrors = obs.events.filter((e) => e.type === "node-error");
    expect(nodeErrors).toHaveLength(1);
  });

  it("hostile confidence.extract throw remains a node-attributed failure", () => {
    const obs = new RecordingObserver();
    const hostile = {
      [Symbol.toPrimitive]: () => { throw new Error("coercion trap"); },
      toString: () => { throw new Error("toString trap"); },
    };
    const nodeDef = makeNodeDef({
      confidence: {
        mode: "value",
        extract: () => { throw hostile; },
      },
    });
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), nodeDef]]),
      new Map([[N("a"), [conditionalEdge("a", "yes", () => true)]]]),
      obs,
    );

    const result = emitRoutingDecisions(ctx, new Map([[N("a"), { value: 1 }]]));

    expect(result.earlyFailure).toMatchObject({
      type: "node-failed",
      nodeId: N("a"),
      error: { kind: "node-crash", nodeId: N("a") },
    });
    expect(obs.events.filter((event) => event.type === "node-error")).toHaveLength(1);
  });

  it("predicate throws → predicate-malformed earlyFailure", () => {
    const obs = new RecordingObserver();
    const edges: EdgeDef[] = [
      conditionalEdge("a", "yes", () => { throw new Error("pred-boom"); }),
      defaultEdge("a", "no"),
    ];
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), makeNodeDef()]]),
      new Map([[N("a"), edges]]),
      obs,
    );
    const result = emitRoutingDecisions(ctx, new Map([[N("a"), { value: 1 }]]));

    expect(result.earlyFailure).toBeDefined();
    expect(result.earlyFailure!.error.kind).toBe("predicate-malformed");
  });

  it("output failing its outputSchema → predicate-malformed earlyFailure before any predicate runs", () => {
    const obs = new RecordingObserver();
    let predicateCalls = 0;
    const nodeDef = makeNodeDef({
      outputSchema: {
        safeParse: () => ({ success: false, error: { message: "expected a number" } }),
      } as unknown as NodeDef<unknown, unknown>["outputSchema"],
    });
    const edges: EdgeDef[] = [
      conditionalEdge("a", "yes", () => { predicateCalls += 1; return true; }),
      defaultEdge("a", "no"),
    ];
    const ctx = makePostWaveCtx(
      [N("a")],
      new Map([[N("a"), nodeDef]]),
      new Map([[N("a"), edges]]),
      obs,
    );

    const result = emitRoutingDecisions(ctx, new Map([[N("a"), "not-a-number"]]));

    expect(result.earlyFailure).toMatchObject({
      type: "node-failed",
      nodeId: N("a"),
      error: {
        kind: "predicate-malformed",
        nodeId: N("a"),
        message: expect.stringContaining("output schema validation failed before predicate evaluation"),
      },
    });
    expect(predicateCalls).toBe(0);
    expect(obs.events.some((e) => e.type === "route-decided")).toBe(false);
    expect(obs.events.filter((e) => e.type === "node-error")).toHaveLength(1);
  });

  it("multiple nodes in wave: routing only for nodes with conditional edges", () => {
    const obs = new RecordingObserver();
    const edges: EdgeDef[] = [
      conditionalEdge("b", "target", () => true),
      defaultEdge("b", "fallback"),
    ];
    const ctx = makePostWaveCtx(
      [N("a"), N("b")],
      new Map([[N("a"), makeNodeDef()], [N("b"), makeNodeDef()]]),
      new Map([
        [N("a"), [unconditionalEdge("a", "c")]],  // no conditional edges
        [N("b"), edges],                            // has conditional edges
      ]),
      obs,
    );
    const result = emitRoutingDecisions(
      ctx,
      new Map([[N("a"), "out-a"], [N("b"), "out-b"]]),
    );

    // Only b gets routing decisions
    expect(result.decisions.size).toBe(1);
    expect(result.decisions.has(N("b"))).toBe(true);
    expect(result.decisions.has(N("a"))).toBe(false);
  });
});
