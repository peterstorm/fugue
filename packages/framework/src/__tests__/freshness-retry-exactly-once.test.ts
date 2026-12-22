/**
 * Regression: a RETRIABLE freshness-index failure must not re-execute the side
 * effects of wave siblings that already succeeded — and must not lose the write
 * witness of the node whose bookkeeping failed.
 *
 * Both halves matter and they pull against each other. Carrying the succeeded
 * siblings forward (so their `run` is not re-invoked) is what stops a duplicate
 * charge/notification. But "this node already has an output" is NOT evidence
 * that "this node's witness was recorded" — the abort happened DURING the
 * bookkeeping. The runtime tracks the two facts separately, so a retry skips
 * re-dispatch while still completing the outstanding freshness work.
 */

import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { N, R, D, NO_SIDE_EFFECTS, NO_CONFIDENCE } from "./_id-helpers.js";
import { witness, witnessValue, RN } from "./_freshness-helpers.js";
import { InMemoryFreshnessIndex } from "../dag-runtime/freshness-check.js";
import type { FreshnessIndex } from "../dag-runtime/freshness-check.js";
import { RecordingObserver } from "../observer/observer.js";
import { runDagStateful, runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { persistDagContext } from "../dag-runtime/persistence.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import type { DagMachineContextPersisted, DagPhase } from "../dag-runtime/types.js";
import { defineDag } from "../executor/define-dag.js";
import { DAG_INPUT } from "../types/ids.js";
import { makeNodeContext } from "../shared/make-node-context.js";
import { ok, err } from "../types/result.js";
import type { NodeDef } from "../types/node.js";
import { type NodeOverride, brandedOverride } from "./_node-override.js";
import type { FreshnessViolationEvent, WriteAttemptedEvent } from "../types/events.js";

const makeNode = (id: string, overrides: NodeOverride = {}): NodeDef<unknown, unknown> => ({
  // @ts-expect-error — branded ID test fixture
  id,
  kind: "transform" as const,
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: async (input: unknown) => ok(input),
  requires: [] as const,
  sideEffects: NO_SIDE_EFFECTS,
  confidence: NO_CONFIDENCE,
  retry: { backoffMs: [0] },
  ...brandedOverride(overrides),
});

const writesTo = (resource: string, version: string) => ({
  kind: "writes" as const,
  safeToRepeat: "test fixture",
  resource: RN(resource),
  extractConditionedOn: () => witness("version", RN(resource), "1"),
  extractNewWitness: () => witnessValue("version", version),
});

/**
 * A freshness index that fails `findConflict` exactly once for a chosen
 * resource — the transient backend blip the retriable error models.
 */
const flakyOnce = (failFor: string): FreshnessIndex => {
  const inner = new InMemoryFreshnessIndex();
  let failed = false;
  return {
    hasRecordedWrite: (identity) => inner.hasRecordedWrite(identity),
    findConflict: async (w, sinceMs) => {
      if (!failed && w.resource === RN(failFor)) {
        failed = true;
        return err({
          kind: "cache-error" as const,
          operation: "findConflict",
          message: "freshness backend unavailable",
        });
      }
      return inner.findConflict(w, sinceMs);
    },
    recordWrite: (event) => inner.recordWrite(event),
  };
};

/** Commit the first write, then lose its acknowledgement. */
const ambiguousCommitOnce = (): FreshnessIndex => {
  const inner = new InMemoryFreshnessIndex();
  let loseAcknowledgement = true;
  return {
    hasRecordedWrite: (identity) => inner.hasRecordedWrite(identity),
    findConflict: (conditionedOn, sinceMs) =>
      inner.findConflict(conditionedOn, sinceMs),
    recordWrite: async (event) => {
      const recorded = await inner.recordWrite(event);
      if (!recorded.ok) return recorded;
      if (loseAcknowledgement) {
        loseAcknowledgement = false;
        return err({
          kind: "cache-error" as const,
          operation: "recordWrite",
          message: "acknowledgement lost after commit",
        });
      }
      return ok(undefined);
    },
  };
};

const ambiguousCommitThenInterveningWrite = (): {
  readonly index: FreshnessIndex;
  readonly inner: InMemoryFreshnessIndex;
} => {
  const inner = new InMemoryFreshnessIndex();
  let first = true;
  const index: FreshnessIndex = {
    hasRecordedWrite: (identity) => inner.hasRecordedWrite(identity),
    findConflict: (conditionedOn, sinceMs) => inner.findConflict(conditionedOn, sinceMs),
    recordWrite: async (event) => {
      const recorded = await inner.recordWrite(event);
      if (!recorded.ok || !first) return recorded;
      first = false;
      await inner.recordWrite({
        ...event,
        runId: R("run-intervening"),
        nodeId: N("intervening-writer"),
        newWitness: witness("version", event.newWitness.resource, "3"),
        succeededAtMs: event.succeededAtMs + 1,
      });
      return err({
        kind: "cache-error",
        operation: "recordWrite",
        message: "acknowledgement lost after commit",
      });
    },
  };
  return { index, inner };
};

describe("retriable freshness failure — wave retry", () => {
  test("does not re-run an already-succeeded sibling's side effect, and still records the outstanding witness", async () => {
    const sideEffectRuns = { alpha: 0, beta: 0 };

    const dag = defineDag({
      id: "freshness-retry",
      nodes: {
        // Both nodes sit in wave 0, so they dispatch concurrently and a single
        // freshness abort covers both.
        alpha: makeNode("alpha", {
          sideEffects: writesTo("pg:alpha", "2"),
          run: async () => {
            sideEffectRuns.alpha += 1;
            return ok({ charged: true });
          },
        }),
        beta: makeNode("beta", {
          sideEffects: writesTo("pg:beta", "2"),
          run: async () => {
            sideEffectRuns.beta += 1;
            return ok({ notified: true });
          },
        }),
        sink: makeNode("sink"),
      },
      edges: [
        { from: DAG_INPUT, to: "alpha" },
        { from: DAG_INPUT, to: "beta" },
        { from: "alpha", to: "sink" },
        { from: "beta", to: "sink" },
      ],
      outputNodeId: "sink",
      defaultRetryLimit: 1,
    });

    const observer = new RecordingObserver();
    const ctx = makeNodeContext({ runId: R("run-fr"), dagId: D("freshness-retry"), observer });

    const result = await runDagStateful(dag, null, ctx, {
      // `beta` is witnessed second, so `alpha`'s bookkeeping has already landed
      // when the abort fires — exactly the partial-progress case.
      freshnessIndex: flakyOnce("pg:beta"),
    });

    expect(result.ok).toBe(true);

    // The critical invariant: the transient freshness blip did NOT replay a
    // side effect that had already succeeded.
    expect(sideEffectRuns.alpha).toBe(1);
    expect(sideEffectRuns.beta).toBe(1);

    // The invariant a naive "just carry the outputs" fix would have broken:
    // beta's write witness is still recorded on the retry rather than skipped
    // because beta happened to have an output already.
    const writes = observer.events.filter(
      (e): e is WriteAttemptedEvent => e.type === "write-attempted",
    );
    expect(writes.map((w) => w.nodeId).sort()).toEqual([N("alpha"), N("beta")]);
    // alpha's witness is recorded once, not re-emitted by the retry.
    expect(writes.filter((w) => w.nodeId === N("alpha"))).toHaveLength(1);
    expect(writes.filter((w) => w.nodeId === N("beta"))).toHaveLength(1);
  });

  test("durable restart preserves partially completed freshness bookkeeping", async () => {
    const sideEffectRuns = { alpha: 0, beta: 0 };
    const dag = defineDag({
      id: "durable-freshness-progress",
      nodes: {
        alpha: makeNode("alpha", {
          sideEffects: writesTo("pg:alpha", "2"),
          run: async () => {
            sideEffectRuns.alpha += 1;
            return ok({ charged: true });
          },
        }),
        beta: makeNode("beta", {
          sideEffects: writesTo("pg:beta", "2"),
          run: async () => {
            sideEffectRuns.beta += 1;
            return ok({ notified: true });
          },
        }),
      },
      edges: [
        { from: DAG_INPUT, to: "alpha" },
        { from: DAG_INPUT, to: "beta" },
      ],
      outputNodeId: "beta",
      defaultRetryLimit: 1,
    });
    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed");
    const durableJob = createInMemoryJob<DagPhase, DagMachineContextPersisted>({
      state: compiled.value.initialState,
      context: persistDagContext(compiled.value.initialContext, dag, null),
    });

    const firstObserver = new RecordingObserver();
    const interrupted = await runDagStatefulOutcome(dag, null, makeNodeContext({
      runId: R("run-durable-freshness"),
      dagId: D("durable-freshness-progress"),
      observer: firstObserver,
    }), {
      jobLike: durableJob,
      freshnessIndex: flakyOnce("pg:beta"),
      // Abort the process slice after the retriable failure was checkpointed,
      // before this executor can consume its own local retry state.
      beforeExecute: (state) => state.kind !== "retrying",
    });

    expect(interrupted.ok).toBe(false);
    expect(durableJob.data.state.kind).toBe("retrying");
    expect(durableJob.data.context.freshnessCompletedNodeIds).toEqual(new Set([N("alpha")]));

    // A second top-level invocation creates a new executor and a fresh default
    // in-memory index, reproducing worker replacement after the checkpoint.
    const resumedObserver = new RecordingObserver();
    const resumed = await runDagStatefulOutcome(dag, null, makeNodeContext({
      runId: R("run-durable-freshness"),
      dagId: D("durable-freshness-progress"),
      observer: resumedObserver,
    }), {
      jobLike: durableJob,
    });

    expect(resumed).toMatchObject({ ok: true, value: { kind: "completed" } });
    expect(sideEffectRuns).toEqual({ alpha: 1, beta: 1 });
    const writes = [...firstObserver.events, ...resumedObserver.events].filter(
      (event): event is WriteAttemptedEvent => event.type === "write-attempted",
    );
    expect(writes.map(({ nodeId }) => nodeId).sort()).toEqual([N("alpha"), N("beta")]);
    expect(writes.filter(({ nodeId }) => nodeId === N("alpha"))).toHaveLength(1);
    expect(durableJob.data.context.freshnessCompletedNodeIds).toEqual(
      new Set([N("alpha"), N("beta")]),
    );
  });

  test("a checkpoint-resumed writer records the freshness witness owed after the node-output checkpoint", async () => {
    let nodeRuns = 0;
    let recordWrites = 0;
    const inner = new InMemoryFreshnessIndex();
    const index: FreshnessIndex = {
      hasRecordedWrite: (identity) => inner.hasRecordedWrite(identity),
      findConflict: (conditionedOn, sinceMs) => inner.findConflict(conditionedOn, sinceMs),
      recordWrite: async (event) => {
        recordWrites += 1;
        return inner.recordWrite(event);
      },
    };
    const dag = defineDag({
      id: "checkpoint-freshness-gap",
      nodes: {
        writer: makeNode("writer", {
          sideEffects: writesTo("pg:checkpoint", "2"),
          run: async () => {
            nodeRuns += 1;
            return ok({ committed: true });
          },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "writer" }],
      outputNodeId: "writer",
    });
    const observer = new RecordingObserver();
    const ctx = makeNodeContext({ runId: R("run-checkpoint-gap"), dagId: D("checkpoint-freshness-gap"), observer });

    const result = await runDagStateful(dag, null, ctx, {
      resumeCheckpoint: new Map([["writer", { committed: true }]]),
      freshnessIndex: index,
    });

    expect(result.ok).toBe(true);
    expect(nodeRuns).toBe(0);
    expect(recordWrites).toBe(1);
    expect(observer.events.filter((event) => event.type === "write-attempted")).toHaveLength(1);
  });

  test("a same-valued writer reroute records a distinct logical execution", async () => {
    let nodeRuns = 0;
    let reviews = 0;
    const observer = new RecordingObserver();
    const dag = defineDag({
      id: "same-valued-freshness-reroute",
      nodes: {
        writer: makeNode("writer", {
          sideEffects: writesTo("pg:reroute", "2"),
          humanReview: { prompt: "Review write" },
          run: async () => {
            nodeRuns += 1;
            return ok({ committed: true });
          },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "writer" }],
      outputNodeId: "writer",
    });

    const result = await runDagStateful(
      dag,
      null,
      makeNodeContext({
        runId: R("run-same-valued-reroute"),
        dagId: D("same-valued-freshness-reroute"),
        observer,
      }),
      {
        onHumanReview: async () => {
          reviews += 1;
          return reviews === 1
            ? { kind: "reroute" as const, targetNodeId: N("writer") }
            : { kind: "approve" as const };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(nodeRuns).toBe(2);
    const writes = observer.events.filter(
      (event): event is WriteAttemptedEvent => event.type === "write-attempted",
    );
    expect(writes).toHaveLength(2);
    expect(writes.map(({ executionEpoch }) => Number(executionEpoch))).toEqual([0, 1]);
    expect(writes.map(({ newWitness }) => newWitness.value)).toEqual(["2", "2"]);
  });

  test("an ambiguously committed write is acknowledged on retry and never conflicts with itself", async () => {
    let nodeRuns = 0;
    const observer = new RecordingObserver();
    const dag = defineDag({
      id: "ambiguous-freshness-commit",
      nodes: {
        writer: makeNode("writer", {
          sideEffects: writesTo("pg:ambiguous", "2"),
          run: async () => {
            nodeRuns += 1;
            return ok({ committed: true });
          },
        }),
      },
      edges: [{ from: DAG_INPUT, to: "writer" }],
      outputNodeId: "writer",
      defaultRetryLimit: 1,
    });
    const ctx = makeNodeContext({ runId: R("run-ambiguous"), dagId: D("ambiguous-freshness-commit"), observer });

    const result = await runDagStateful(dag, null, ctx, {
      freshnessIndex: ambiguousCommitOnce(),
    });

    expect(result.ok).toBe(true);
    expect(nodeRuns).toBe(1);
    const violations = observer.events.filter(
      (event): event is FreshnessViolationEvent => event.type === "freshness-violation",
    );
    expect(violations).toHaveLength(0);
    const writes = observer.events.filter(
      (event): event is WriteAttemptedEvent => event.type === "write-attempted",
    );
    expect(writes).toHaveLength(1);
    expect(Number(writes[0]!.executionEpoch)).toBe(0);
  });

  test("a lost acknowledgement remains discoverable after an intervening write supersedes it", async () => {
    const observer = new RecordingObserver();
    const { index, inner } = ambiguousCommitThenInterveningWrite();
    const dag = defineDag({
      id: "intervening-freshness-write",
      nodes: {
        writer: makeNode("writer", {
          sideEffects: writesTo("pg:interleaving", "2"),
          run: async () => ok({ committed: true }),
        }),
      },
      edges: [{ from: DAG_INPUT, to: "writer" }],
      outputNodeId: "writer",
      defaultRetryLimit: 1,
    });

    const result = await runDagStateful(
      dag,
      null,
      makeNodeContext({
        runId: R("run-interleaving"),
        dagId: D("intervening-freshness-write"),
        observer,
      }),
      { freshnessIndex: index },
    );

    expect(result.ok).toBe(true);
    expect(observer.events.filter((event) => event.type === "write-attempted")).toHaveLength(1);
    expect(observer.events.filter((event) => event.type === "freshness-violation")).toHaveLength(0);
    expect(
      await inner.findConflict(
        witness("version", RN("pg:interleaving"), "3"),
        0,
      ),
    ).toEqual({ ok: true, value: null });
  });
});
