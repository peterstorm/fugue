import { witness, witnessValue, RN } from "./_freshness-helpers.js";
// Phase 4 — HumanInterventionEvent tests
// Verifies that `HumanInterventionEvent` is emitted via the observer for each
// human-action variant, with correct fields (actor, action, context, elapsedMs).

import { describe, test, expect } from "bun:test";
import { DAG_INPUT } from "../types/ids.js";
import { z } from "zod";
import { N, R, D, NO_SIDE_EFFECTS, NO_CONFIDENCE } from "./_id-helpers.js";
import { confidence } from "../types/confidence.js";
import { RecordingObserver } from "../observer/observer.js";
import { ok } from "../types/result.js";
import { runDagStateful, runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { defineDag } from "../executor/define-dag.js";
import type { NodeDef, NodeContext } from "../types/node.js";
import { type NodeOverride, brandedOverride } from "./_node-override.js";
import type { HumanInterventionEvent } from "../types/events.js";
import type { DagMachineContextPersisted, DagPhase, HumanAction } from "../dag-runtime/types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeNode = (
  id: string,
  overrides: NodeOverride = {},
): NodeDef<unknown, unknown> => ({
  // @ts-expect-error — branded ID test fixture
  id,
  kind: "transform" as const,
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: async (input: unknown) => ok(input),
  requires: [] as const,
  sideEffects: NO_SIDE_EFFECTS,
  confidence: NO_CONFIDENCE,
  ...brandedOverride(overrides),
});

const makeDag = (nodeOverrides?: Partial<NodeDef<unknown, unknown>>) =>
  defineDag({
    id: "test-human",
    nodes: {
      review: makeNode("review", {
        humanReview: { prompt: "Approve this?" },
        ...nodeOverrides,
      }),
      final: makeNode("final"),
    },
    edges: [{ from: DAG_INPUT, to: "review" }, { from: "review", to: "final" }],
  });

const makeCtx = (observer: RecordingObserver): NodeContext =>
  makeNodeContext({
    runId: R("run-1"),
    dagId: D("test-human"),
    observer,
  });

const findInterventionEvent = (
  events: readonly unknown[],
): HumanInterventionEvent | undefined =>
  (events as any[]).find(
    (e) => e.type === "human-intervention",
  ) as HumanInterventionEvent | undefined;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Phase 4 — HumanInterventionEvent", () => {
  test("approve emits human-intervention with kind=approve and actor=unknown", async () => {
    const dag = makeDag();
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.type).toBe("human-intervention");
    expect(evt!.action.kind).toBe("approve");
    expect(evt!.actor).toBe("unknown");
    expect(evt!.nodeId).toBe(N("review"));
    expect(evt!.runId).toBe(R("run-1"));
    expect(evt!.dagId).toBe(D("test-human"));
  });

  test("approve with actor populates actor field", async () => {
    const dag = makeDag();
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const, actor: "alice" }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.actor).toBe("alice");
  });

  test("approve-with-edit captures originalOutput, replacedOutput, and diff", async () => {
    const dag = defineDag({
      id: "test-human",
      nodes: {
        review: makeNode("review", {
          humanReview: { prompt: "Approve this?" },
          run: async () => ok({ data: "original" }),
        }),
        final: makeNode("final"),
      },
      edges: [{ from: DAG_INPUT, to: "review" }, { from: "review", to: "final" }],
    });
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, null, ctx, {
      onHumanReview: async () => ({
        kind: "approve-with-edit" as const,
        newOutput: { data: "edited" },
      }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.action.kind).toBe("approve-with-edit");
    if (evt!.action.kind === "approve-with-edit") {
      expect(evt!.action.originalOutput).toEqual({ data: "original" });
      expect(evt!.action.replacedOutput).toEqual({ data: "edited" });
      expect(evt!.action.diff.length).toBeGreaterThan(0);
      // diff should contain a replace op for /data
      expect(evt!.action.diff).toContainEqual({
        op: "replace",
        path: "/data",
        value: "edited",
      });
    }
  });

  test("reject captures reason", async () => {
    const dag = makeDag();
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({
        kind: "reject" as const,
        reason: "bad output",
      }),
    });

    // Reject causes a failed run
    expect(result.ok).toBe(false);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.action.kind).toBe("reject");
    if (evt!.action.kind === "reject") {
      expect(evt!.action.reason).toBe("bad output");
    }
  });

  test("reroute captures targetNodeId", async () => {
    const dag = defineDag({
      id: "test-human",
      nodes: {
        a: makeNode("a"),
        review: makeNode("review", {
          humanReview: { prompt: "Approve this?" },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "review" }],
      outputNodeId: "review",
    });
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    let callCount = 0;
    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async (): Promise<HumanAction> => {
        callCount++;
        if (callCount === 1) {
          return { kind: "reroute", targetNodeId: N("a") };
        }
        return { kind: "approve" };
      },
    });

    expect(result.ok).toBe(true);
    // Should have two intervention events: reroute then approve
    const interventions = observer.events.filter(
      (e) => e.type === "human-intervention",
    ) as HumanInterventionEvent[];
    expect(interventions.length).toBe(2);
    const rerouteEvt = interventions[0]!;
    expect(rerouteEvt.action.kind).toBe("reroute");
    if (rerouteEvt.action.kind === "reroute") {
      expect(rerouteEvt.action.targetNodeId).toBe(N("a"));
    }
  });

  test("context.nodeSideEffects reflects node declaration", async () => {
    const dag = makeDag({
      sideEffects: { kind: "writes", safeToRepeat: "test fixture", resource: RN("postgres:orders") },
    });
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.context.nodeSideEffects).toBe("writes");
  });

  test("context.nodeConfidence is populated when node has confidence mode=value", async () => {
    const dag = makeDag({
      confidence: {
        mode: "value" as const,
        extract: () => confidence("high", "heuristic"),
      },
    });
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.context.nodeConfidence).toEqual(confidence("high", "heuristic"));
  });

  test("context.nodeConfidence is null when node has confidence mode=none", async () => {
    const dag = makeDag(); // default: NO_CONFIDENCE = { mode: "none" }
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.context.nodeConfidence).toBeNull();
  });

  test("elapsedMsSinceAwait is a non-negative number", async () => {
    const dag = makeDag();
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(typeof evt!.elapsedMsSinceAwait).toBe("number");
    expect(evt!.elapsedMsSinceAwait).toBeGreaterThanOrEqual(0);
  });

  test("timestamp is a Date instance", async () => {
    const dag = makeDag();
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.timestamp).toBeInstanceOf(Date);
  });

  test("I8: priorWitnesses context contains witnesses from earlier waves", async () => {
    const dag = defineDag({
      id: "test-witnesses",
      nodes: {
        reader: makeNode("reader", {
          sideEffects: { kind: "reads", resource: RN("postgres:orders"), extractWitness: (output: unknown) => witnessValue("version", String((output as { version: number }).version)) },
          run: async () => ok({ version: 42 }),
        }),
        review: makeNode("review", {
          humanReview: { prompt: "Approve?" },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "reader" }, { from: "reader", to: "review" }],
    });
    const observer = new RecordingObserver();
    const ctx = makeNodeContext({
      runId: R("run-1"),
      dagId: D("test-witnesses"),
      observer,
    });

    const result = await runDagStateful(dag, null, ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.context.priorWitnesses).toContainEqual(witness("version", RN("postgres:orders"), "42"));
  });

  test("durable suspend/resume preserves prior witnesses across a new executor", async () => {
    const dag = defineDag({
      id: "durable-witnesses",
      nodes: {
        reader: makeNode("reader", {
          sideEffects: {
            kind: "reads",
            resource: RN("postgres:orders"),
            extractWitness: (output: unknown) =>
              witnessValue("version", String((output as { version: number }).version)),
          },
          run: async () => ok({ version: 42 }),
        }),
        review: makeNode("review", { humanReview: { prompt: "Approve?" } }),
      },
      edges: [{ from: DAG_INPUT, to: "reader" }, { from: "reader", to: "review" }],
    });
    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed");
    const durableJob = createInMemoryJob<DagPhase, DagMachineContextPersisted>({
      state: compiled.value.initialState,
      context: persistDagContext(compiled.value.initialContext, dag, null),
    });

    const parked = await runDagStatefulOutcome(dag, null, makeNodeContext({
      runId: R("durable-witness-run"),
      dagId: D("durable-witnesses"),
      observer: new RecordingObserver(),
    }), {
      jobLike: durableJob,
      onHumanReview: async () => ({ kind: "pending" as const }),
    });
    expect(parked).toMatchObject({ ok: true, value: { kind: "suspended" } });
    expect(durableJob.data.context.priorWitnesses.get("postgres:orders")).toEqual(
      witness("version", RN("postgres:orders"), "42"),
    );

    // A second top-level invocation builds a new executor, reproducing the
    // process/requeue lifetime that used to reset its local witness Map.
    const resumedObserver = new RecordingObserver();
    const resumed = await runDagStatefulOutcome(dag, null, makeNodeContext({
      runId: R("durable-witness-run"),
      dagId: D("durable-witnesses"),
      observer: resumedObserver,
    }), {
      jobLike: durableJob,
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(resumed).toMatchObject({ ok: true, value: { kind: "completed" } });
    const intervention = findInterventionEvent(resumedObserver.events);
    expect(intervention?.context.priorWitnesses).toContainEqual(
      witness("version", RN("postgres:orders"), "42"),
    );
  });

  test("I9: retrying-hook path emits HumanInterventionEvent", async () => {
    const dag = defineDag({
      id: "test-hook-retry",
      nodes: {
        review: makeNode("review", {
          humanReview: { prompt: "Approve this?" },
        }),
        final: makeNode("final"),
      },
      edges: [{ from: DAG_INPUT, to: "review" }, { from: "review", to: "final" }],
    });
    const observer = new RecordingObserver();
    const ctx = makeNodeContext({
      runId: R("run-1"),
      dagId: D("test-hook-retry"),
      observer,
    });

    let hookCallCount = 0;
    const onHumanReview = async () => {
      hookCallCount++;
      if (hookCallCount === 1) throw new Error("hook crash");
      return { kind: "approve" as const, actor: "bob" };
    };

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview,
      retryLimits: { review: 3 },
      random: () => 0, // eliminate jitter delay
    });

    expect(result.ok).toBe(true);
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeDefined();
    expect(evt!.actor).toBe("bob");
  });

  test("S15: confidence extraction failure is fail-closed — run fails, no intervention event", async () => {
    const dag = makeDag({
      confidence: {
        mode: "value" as const,
        extract: () => {
          throw new Error("extract boom");
        },
      },
    });
    const observer = new RecordingObserver();
    const ctx = makeCtx(observer);

    const result = await runDagStateful(dag, "hello", ctx, {
      onHumanReview: async () => ({ kind: "approve" as const }),
    });

    expect(result.ok).toBe(false);
    // The error may surface as node-crash directly, or wrapped as retry-exhausted
    // if the framework re-enters retry on a non-retriable node-crash.
    if (!result.ok) {
      expect(["node-crash", "retry-exhausted"]).toContain(result.error.kind);
    }
    const evt = findInterventionEvent(observer.events);
    expect(evt).toBeUndefined();
    const errEvt = observer.events.find((e) => e.type === "node-error");
    expect(errEvt).toBeDefined();
  });
});
