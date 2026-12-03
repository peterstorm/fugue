// dag-runtime-stateful.test.ts — end-to-end tests for runDagStateful via in-memory JobLike
// Covers: linear, fan-out, fan-in, diamond, retry transient, retry exhausted,
//         HITL approve, approve-with-edit, reject, reroute-back, abort

import type { RunId } from "../types/ids.js";
import { testNodeContext } from "./_context-factories.js";
import type { NodeId } from "../types/ids.js";
import { DAG_INPUT } from "../types/ids.js";
import { describe, it, expect, mock } from "bun:test";
import { z } from "zod";
import { runDagStateful, runDagStatefulOutcome } from "../dag-runtime/run-dag-stateful.js";
import { createInMemoryJob } from "../queue/in-memory-job.js";
import type { KernelCheckpoint } from "../state-machine/types.js";
import { GENESIS_TRANSITIONS, type TransitionOrdinal } from "../state-machine/transition-ordinal.js";
import { compileDagToMachine } from "../dag-runtime/machine.js";
import { defineDag } from "../executor/define-dag.js";
import type { DagDef, EdgeDefRawInput } from "../types/dag.js";
import type { NodeDef, NodeContext } from "../types/node.js";
import { type NodeOverride, brandedOverride } from "./_node-override.js";
import type { FrameworkError } from "../types/errors.js";
import type { HumanAction } from "../dag-runtime/types.js";
import { ok, err } from "../types/result.js";
import { N } from "./_id-helpers.js";
import { RecordingObserver } from "../observer/observer.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const noop = async (_input: unknown, _ctx: NodeContext) => ok(undefined as unknown);

const makeNode = (
  id: string,
  overrides: NodeOverride = {},
): NodeDef<unknown, unknown> => ({
  // @ts-expect-error — branded ID test fixture
  id,
  kind: "transform",
  inputSchema: z.unknown(),
  outputSchema: z.unknown(),
  run: noop as never,
  requires: [],
  sideEffects: { kind: "none" },
  confidence: { mode: "none" },
  ...brandedOverride(overrides),
});

const makeCtx = (): NodeContext => testNodeContext({ runId: "test-run-id" as RunId });

interface MakeDagOverrides {
  readonly id?: string;
  readonly nodes?: readonly NodeDef<unknown, unknown>[];
  readonly edges?: readonly EdgeDefRawInput[];
  readonly outputNodeId?: string;
  readonly retryLimits?: Readonly<Record<string, number>>;
  readonly defaultRetryLimit?: number;
  readonly evalJudges?: DagDef["evalJudges"];
}

// Test helper: accepts the array form (legacy ergonomics) and converts to
// the record form `defineDag` expects. Every constructed DAG passes through
// validateDagShape so test setup errors surface at the `makeDag(...)` line.
const makeDag = (overrides: MakeDagOverrides = {}): DagDef => {
  const nodes = overrides.nodes ?? [];
  return defineDag({
    id: overrides.id ?? "test-dag",
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges: overrides.edges ?? [],
    outputNodeId: overrides.outputNodeId,
    evalJudges: overrides.evalJudges,
    retryLimits: overrides.retryLimits,
    defaultRetryLimit: overrides.defaultRetryLimit,
  });
};

// ---------------------------------------------------------------------------
// 1. Linear DAG: A -> B -> C
// ---------------------------------------------------------------------------

describe("runDagStateful — linear DAG", () => {
  it("runs A -> B -> C and returns last node output", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          run: async () => ok("a-out"),
        }),
        makeNode("b", {
          run: async (input) => ok(`b-received-${input}`),
        }),
        makeNode("c", {
          run: async (input) => ok(`c-received-${input}`),
        }),
      ],
      edges: [
        { from: DAG_INPUT, to: "a" },
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    });

    const result = await runDagStateful<unknown, string>(dag, "input", makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe("c-received-b-received-a-out");
    }
  });

  it("linear DAG with explicit outputNodeId returns that node's output", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", { run: async () => ok("b-out") }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
      outputNodeId: "a",
    });

    const result = await runDagStateful<unknown, string>(dag, null, makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe("a-out");
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Fan-out DAG: A -> B, A -> C (B and C run in parallel)
// ---------------------------------------------------------------------------

describe("runDagStateful — fan-out DAG", () => {
  it("A -> B, A -> C: both B and C receive A's output", async () => {
    const calls: string[] = [];

    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", {
          run: async (input) => {
            calls.push("b");
            return ok(`b-from-${input}`);
          },
        }),
        makeNode("c", {
          run: async (input) => {
            calls.push("c");
            return ok(`c-from-${input}`);
          },
        }),
      ],
      edges: [
        { from: DAG_INPUT, to: "a" },
        { from: "a", to: "b" },
        { from: "a", to: "c" },
      ],
      outputNodeId: "b",
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(true);
    expect(calls).toContain("b");
    expect(calls).toContain("c");
  });
});

// ---------------------------------------------------------------------------
// 3. Fan-in DAG: A, B -> C (C receives both A and B outputs)
// ---------------------------------------------------------------------------

describe("runDagStateful — fan-in DAG", () => {
  it("A, B -> C: C receives multi-dep object", async () => {
    let cInput: unknown = undefined;

    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", { run: async () => ok("b-out") }),
        makeNode("c", {
          run: async (input) => {
            cInput = input;
            return ok("c-out");
          },
        }),
      ],
      edges: [
        { from: DAG_INPUT, to: "a" },
        { from: DAG_INPUT, to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "c" },
      ],
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(true);
    expect(cInput).toEqual({ a: "a-out", b: "b-out" });
  });
});

// ---------------------------------------------------------------------------
// 4. Diamond DAG: A -> B, A -> C, B + C -> D
// ---------------------------------------------------------------------------

describe("runDagStateful — diamond DAG", () => {
  it("A -> B, A -> C, B+C -> D: all run in correct order", async () => {
    const order: string[] = [];

    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => { order.push("a"); return ok("a"); } }),
        makeNode("b", { run: async () => { order.push("b"); return ok("b"); } }),
        makeNode("c", { run: async () => { order.push("c"); return ok("c"); } }),
        makeNode("d", {
          run: async (_input) => { order.push("d"); return ok("d-out"); },
        }),
      ],
      edges: [
        { from: DAG_INPUT, to: "a" },
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
      ],
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(true);
    // A must come before B and C; D must come after B and C
    expect(order[0]).toBe("a");
    expect(order[order.length - 1]).toBe("d");
  });
});

// ---------------------------------------------------------------------------
// 5. Retry transient — node fails once then succeeds
// ---------------------------------------------------------------------------

describe("runDagStateful — retry transient", () => {
  it("node fails once then succeeds within retry budget (FR-026, FR-027)", async () => {
    let attempts = 0;

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          // Override backoff to 0ms for fast tests
          retry: { backoffMs: [0, 0, 0], jitterRatio: 0 },
          run: async () => {
            attempts++;
            if (attempts < 2) {
              return err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "a" as NodeId, message: "transient" });
            }
            return ok("recovered");
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      defaultRetryLimit: 2,
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe("recovered");
    }
    expect(attempts).toBe(2);
  });

  it("jitter is applied (delay > 0) when jitterRatio > 0", async () => {
    let attempts = 0;
    const start = Date.now();

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          retry: { backoffMs: [10], jitterRatio: 0.5 },
          run: async () => {
            attempts++;
            if (attempts < 2) return err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "a" as NodeId, message: "t" });
            return ok("ok");
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      defaultRetryLimit: 1,
    });

    await runDagStateful(dag, null, makeCtx());
    // Should have taken at least ~10ms from backoff
    expect(Date.now() - start).toBeGreaterThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// 6. Retry exhausted — node always fails
// ---------------------------------------------------------------------------

describe("runDagStateful — retry exhausted", () => {
  it("node fails all attempts => err(retry-exhausted)", async () => {
    let attempts = 0;

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          retry: { backoffMs: [0], jitterRatio: 0 },
          run: async () => {
            attempts++;
            return err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "a" as NodeId, message: "always fails" });
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      defaultRetryLimit: 2,
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("retry-exhausted");
      if (result.error.kind === "retry-exhausted") {
        expect(result.error.nodeId).toBe(N("a"));
      }
    }
    expect(attempts).toBe(3); // initial + 2 retries
  });

  it("no retries configured => fails immediately on first error", async () => {
    let attempts = 0;

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          run: async () => {
            attempts++;
            return err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "a" as NodeId, message: "boom" });
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      // defaultRetryLimit = 0 (default)
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("retry-exhausted");
    }
    expect(attempts).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. HITL: approve
// ---------------------------------------------------------------------------

describe("runDagStateful — HITL approve", () => {
  it("node with humanReview pauses, approve advances to succeeded", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Please review" },
          run: async () => ok("node-output"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const onHumanReview = mock(
      async (_req: { nodeId: string; output: unknown; prompt: string }): Promise<HumanAction> => ({ kind: "approve" }),
    );

    const result = await runDagStateful(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(true);
    expect(onHumanReview).toHaveBeenCalledTimes(1);
    const callArg = onHumanReview.mock.calls[0]![0];
    expect(callArg.nodeId).toBe("a");
    expect(callArg.prompt).toBe("Please review");
    expect(callArg.output).toBe("node-output");
  });
});

// ---------------------------------------------------------------------------
// 8. HITL: approve-with-edit
// ---------------------------------------------------------------------------

describe("runDagStateful — HITL approve-with-edit", () => {
  it("approve-with-edit replaces node output and succeeds with edited value", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Edit if needed" },
          run: async () => ok("original"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => ({
      kind: "approve-with-edit",
      newOutput: "edited-value",
    });

    const result = await runDagStateful<unknown, string>(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe("edited-value");
    }
  });

  // ADR-0060 fail-closed post-commit hook, END TO END.
  //
  // `runStateMachine` rethrows an `onCommitted` failure AFTER the checkpoint is
  // durable, so the owning shell fails the run closed rather than reporting
  // success for a run whose effectively-once side effect never happened. That
  // rethrow was only ever exercised against the hook factory in isolation; these
  // cases drive it through the real `runDagStateful` composition, which is the
  // path production actually takes (`run-dag-stateful.ts` translates the generic
  // `onCommitted` into `onDecisionConsumed`).
  it("a throwing onDecisionConsumed fails the run closed rather than reporting success", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Approve?" },
          run: async () => ok("original"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
      defaultRetryLimit: 0,
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => ({ kind: "approve" });
    let consumed = 0;
    const onDecisionConsumed = async (): Promise<void> => {
      consumed += 1;
      throw new Error("decision store unreachable");
    };

    const result = await runDagStateful(dag, null, makeCtx(), {
      onHumanReview,
      onDecisionConsumed,
    });

    // The hook DID fire (the decision was committed first) …
    expect(consumed).toBe(1);
    // … and its failure is authoritative: the run must NOT report success.
    expect(result.ok).toBe(false);
  });

  it("a succeeding onDecisionConsumed leaves the approved run successful", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Approve?" },
          run: async () => ok("original"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
      defaultRetryLimit: 0,
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => ({ kind: "approve" });
    const consumedNodes: string[] = [];

    const result = await runDagStateful<unknown, string>(dag, null, makeCtx(), {
      onHumanReview,
      onDecisionConsumed: (nodeId) => { consumedNodes.push(nodeId as string); },
    });

    // Pins the CONTRACT the failing twin depends on: the hook fires exactly once,
    // named for the resolved gate, and a clean hook does not disturb the outcome.
    expect(consumedNodes).toEqual(["a"]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe("original");
  });

  // Wave 2 §2.5: a reviewer's edited output must conform to the node's
  // outputSchema. Without this guard, a mis-typed edit silently propagates to
  // downstream nodes.
  it("approve-with-edit with schema-violating output fails the run (validation, retry-exhausted, or node-crash)", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Edit if needed" },
          outputSchema: z.object({ score: z.number() }),
          run: async () => ok({ score: 0.5 }),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
      // No retries — first validation failure surfaces as terminal.
      defaultRetryLimit: 0,
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => ({
      kind: "approve-with-edit",
      newOutput: { score: "not-a-number" }, // wrong shape
    });

    const result = await runDagStateful(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Validation failure from the executor flows through the hook-crash
      // path; with retryLimit=0 it surfaces as retry-exhausted carrying the
      // validation message, or directly as validation if it fast-fails.
      const isExpectedKind =
        result.error.kind === "validation" ||
        result.error.kind === "retry-exhausted" ||
        result.error.kind === "node-crash";
      expect(isExpectedKind).toBe(true);
      if (result.error.kind === "retry-exhausted") {
        expect(result.error.lastError).toContain("approve-with-edit");
      } else {
        const msg =
          result.error.kind === "validation"
            ? result.error.message
            : result.error.kind === "node-crash"
              ? result.error.message
              : "";
        expect(msg).toContain("approve-with-edit");
        expect(msg).toContain("schema");
      }
    }
  });

  it("approve-with-edit retries the hook when validation fails (retry budget allows reviewer to fix)", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Edit if needed" },
          outputSchema: z.object({ score: z.number() }),
          retry: { backoffMs: [1, 1], jitterRatio: 0 },
          run: async () => ok({ score: 0.5 }),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      outputNodeId: "a",
      // Budget for two hook-retries — first attempt has bad output, second succeeds.
      defaultRetryLimit: 2,
    });

    let call = 0;
    const onHumanReview = async (_req: unknown): Promise<HumanAction> => {
      call++;
      // First attempt: bad output. Second attempt: valid output.
      return call === 1
        ? { kind: "approve-with-edit", newOutput: { score: "bad" } }
        : { kind: "approve-with-edit", newOutput: { score: 0.9 } };
    };

    const result = await runDagStateful(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ score: 0.9 });
    }
    expect(call).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 9. HITL: reject
// ---------------------------------------------------------------------------

describe("runDagStateful — HITL reject", () => {
  it("reject => err(rejected) with reason and nodeId (FR-030)", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          humanReview: { prompt: "Review this" },
          run: async () => ok("output"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => ({
      kind: "reject",
      reason: "not acceptable",
    });

    const result = await runDagStateful(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("rejected");
      if (result.error.kind === "rejected") {
        expect(result.error.reason).toBe("not acceptable");
        expect(result.error.nodeId).toBe(N("a"));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 10. HITL: reroute-back
// ---------------------------------------------------------------------------

describe("runDagStateful — HITL reroute-back", () => {
  it("reroute to earlier wave reruns from that wave (FR-031)", async () => {
    const runCounts: Record<string, number> = { a: 0, b: 0 };

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          run: async () => {
            runCounts["a"]!++;
            return ok(`a-run-${runCounts["a"]}`);
          },
        }),
        makeNode("b", {
          humanReview: { prompt: "Review B output" },
          run: async () => {
            runCounts["b"]!++;
            return ok(`b-run-${runCounts["b"]}`);
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
      outputNodeId: "b",
    });

    let rerouteCount = 0;
    const onHumanReview = async (_req: unknown): Promise<HumanAction> => {
      rerouteCount++;
      if (rerouteCount === 1) {
        // First time: reroute back to wave 0 (node "a")
        return { kind: "reroute", targetNodeId: N("a") };
      }
      // Second time: approve
      return { kind: "approve" };
    };

    const result = await runDagStateful(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(true);
    // "a" should have been run twice (once original, once after reroute)
    expect(runCounts["a"]).toBe(2);
    // "b" should have been run twice (once original, once after reroute)
    expect(runCounts["b"]).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 11. Abort
// ---------------------------------------------------------------------------

describe("runDagStateful — abort", () => {
  it("contains hostile values thrown by the kernel while converting its failure", async () => {
    const throwingCause = new Error("kernel failed");
    Object.defineProperty(throwingCause, "cause", {
      get(): never { throw new Error("cause getter escaped"); },
    });
    const hostileCoercion = {
      get cause(): never { throw new Error("cause getter escaped"); },
      get message(): never { throw new Error("message getter escaped"); },
      [Symbol.toPrimitive](): never { throw new Error("coercion escaped"); },
    };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const dag = makeDag({
      nodes: [makeNode("a", { run: async () => ok("out") })],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    for (const thrown of [throwingCause, hostileCoercion, revoked.proxy]) {
      const result = await runDagStateful(dag, null, makeCtx(), {
        beforeExecute: () => { throw thrown; },
      });

      expect(result.ok).toBe(false);
      if (!result.ok && result.error.kind === "node-crash") {
        expect(result.error.nodeId).toBe(N("__executor__"));
        expect(typeof result.error.message).toBe("string");
      }
    }
  });

  it("does not classify unrelated error text as beforeExecute control flow", async () => {
    const dag = makeDag({
      nodes: [makeNode("a", { run: async () => ok("out") })],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const result = await runDagStateful(dag, null, makeCtx(), {
      beforeExecute: () => {
        throw new Error("database aborted by beforeExecute cleanup failed");
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.message).toContain("database aborted by beforeExecute");
      }
    }
  });

  it("abort event delivered to machine produces err(aborted) (FR-033)", async () => {
    // `abort` is an EXTERNAL signal — the executor never emits it — so this
    // drives the machine directly with a pre-loaded aborted state rather than
    // going through the executor.
    const dag = makeDag({
      nodes: [makeNode("a", { run: async () => ok("out") })],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed in test setup");
    const { initialContext } = compiled.value;

    // Create a job that is already in failed/aborted state
    const abortedJob = createInMemoryJob<
      import("../dag-runtime/types.js").DagPhase,
      import("../dag-runtime/types.js").DagMachineContext
    >({
      state: {
        kind: "failed",
        error: { kind: "aborted", reason: "user cancelled" },
      },
      context: initialContext,
    });

    // runDagStateful with a pre-failed job — machine is already terminal
    const result = await runDagStateful(dag, null, makeCtx(), { jobLike: abortedJob });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("aborted");
      if (result.error.kind === "aborted") {
        expect(result.error.reason).toBe("user cancelled");
      }
    }
  });

  it("aborting mid-run: the node observes ctx.signal and cooperatively resolves Err(aborted)", async () => {
    const controller = new AbortController();
    let observedSignalAborted = false;
    const slowNode: NodeDef<unknown, unknown, FrameworkError> = {
      id: N("slow"),
      kind: "transform",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      requires: [],
      sideEffects: { kind: "none" },
  confidence: { mode: "none" },
      run: async (_input, ctx) => {
        const start = Date.now();
        // Bound the loop to keep the test fast even if the signal never fires.
        while (Date.now() - start < 5000) {
          if (ctx.signal?.aborted) {
            observedSignalAborted = true;
            return err({ kind: "aborted" as const, reason: "signal" });
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        return ok(undefined);
      },
    };

    const dag = makeDag({ nodes: [slowNode as NodeDef<unknown, unknown>], edges: [{ from: DAG_INPUT, to: "slow" }] });

    const ctx: NodeContext = { ...makeCtx(), signal: controller.signal };

    setTimeout(() => controller.abort(), 50);
    const result = await runDagStateful(dag, undefined, ctx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // `aborted` is a fast-fail kind — the retry budget must not be consumed
      // when the caller cancels. See retry-policy.ts:handleNodeFailed.
      expect(result.error.kind).toBe("aborted");
    }
    expect(observedSignalAborted).toBe(true);
  });

  it("node throw produces a non-retriable node-crash without consuming retry budget", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          run: async () => {
            throw new Error("unexpected crash");
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("node-crash");
      if (result.error.kind === "node-crash") {
        expect(result.error.retriability).toBe("non-retriable");
        expect(result.error.message).toBe("unexpected crash");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 12. Input/Output validation (FR-025)
// ---------------------------------------------------------------------------

describe("runDagStateful — validation (FR-025)", () => {
  it("fails when node input fails schema validation", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          inputSchema: z.object({ name: z.string() }),
          run: async () => ok("out"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    // dag input is a number, not an object with name: string
    const result = await runDagStateful(dag, 42, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Wave 7 §7.3: validation errors fail-fast (deterministic, not transient)
      // and surface their original kind instead of being wrapped in retry-exhausted.
      expect(result.error.kind).toBe("validation");
    }
  });

  it("fails when node output fails schema validation", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          outputSchema: z.string(),
          run: async () => ok(42 as unknown), // returns a number when string expected
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("validation");
    }
  });

  it("passes when schemas are satisfied", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          inputSchema: z.string(),
          outputSchema: z.number(),
          run: async (input: unknown) => ok((input as string).length as number),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const result = await runDagStateful(dag, "hello", makeCtx());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe(5);
    }
  });
});

// ---------------------------------------------------------------------------
// 13. Observer events emitted
// ---------------------------------------------------------------------------

describe("runDagStateful — observer events", () => {
  it("emits run-start, node-start, node-end, run-end events", async () => {
    const events: string[] = [];
    const observer = {
      observe(e: { type: string }) {
        if (["node-start", "node-end", "run-start", "run-end", "node-skipped", "node-error"].includes(e.type)) {
          events.push(e.type);
        }
      },
    };

    const dag = makeDag({
      nodes: [makeNode("a", { run: async () => ok("out") })],
      edges: [{ from: DAG_INPUT, to: "a" }],
    });

    const ctx: NodeContext = { ...makeCtx(), observer };
    await runDagStateful(dag, null, ctx);

    expect(events).toContain("node-start");
    expect(events).toContain("node-end");
    expect(events).toContain("run-end");
  });

  it("emits run-start exactly once per run (not duplicated by executor)", async () => {
    const events: string[] = [];
    const observer = {
      observe(e: { type: string }) {
        if (["node-start", "node-end", "run-start", "run-end", "node-skipped", "node-error"].includes(e.type)) {
          events.push(e.type);
        }
      },
    };

    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", { run: async () => ok("b-out") }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
    });

    const ctx: NodeContext = { ...makeCtx(), observer };
    await runDagStateful(dag, null, ctx);

    const runStartCount = events.filter((e) => e === "run-start").length;
    expect(runStartCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 14. Durable job — checkpoint is updated on each successful transition
// ---------------------------------------------------------------------------

describe("runDagStateful — durable job checkpointing", () => {
  it("job state is updated after each transition", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", { run: async () => ok("b-out") }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
    });

    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed in test setup");
    const { initialContext, initialState } = compiled.value;
    const job = createInMemoryJob({ state: initialState, context: initialContext });

    await runDagStateful(dag, null, makeCtx(), { jobLike: job });

    // Final state should be succeeded
    expect(job.data.state.kind).toBe("succeeded");
    // Events were appended for each successful transition
    expect(job.events.length).toBeGreaterThan(0);
    // Progress was updated
    expect(job.progress).toBe(100);
  });

  // Wave 2 §2.1: the BullMQ adapter serializes context via JSON, which
  // strips closures (NodeDef.run, Zod schemas). Storing the full DagDef in
  // every checkpoint also wastes Redis bandwidth on data that's already
  // derivable from the call-site DAG.
  //
  // wrapDagJobLike strips `dag` and `incomingByNode` on updateData and
  // re-injects them from the live call-site on data-read. This test verifies
  // the contract by snooping on a custom jobLike between the wrapper and
  // disk: writes never carry `dag` or `incomingByNode`.
  it("persisted snapshot omits dag and incomingByNode; reads re-inject live values", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", { run: async () => ok("b-out") }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
    });

    // Snoop on every updateData write to the inner store.
    const snapshots: Array<{ state: unknown; context: Record<string, unknown> }> = [];
    let snapshot: { state: unknown; context: unknown; transitions: TransitionOrdinal } = {
      state: { kind: "pending" } as const,
      context: {} as unknown,
      transitions: GENESIS_TRANSITIONS,
    };
    const innerJob = {
      get data() {
        return snapshot as KernelCheckpoint<import("../dag-runtime/types.js").DagPhase, import("../dag-runtime/types.js").DagMachineContext>;
      },
      async updateData(d: KernelCheckpoint<import("../dag-runtime/types.js").DagPhase, import("../dag-runtime/types.js").DagMachineContext>) {
        snapshots.push({ state: d.state, context: d.context as unknown as Record<string, unknown> });
        snapshot = d;
      },
      async updateProgress() {},
      async appendEvent() {},
    };

    // Seed the inner with the proper initial context BEFORE running.
    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed in test setup");
    snapshot = { state: compiled.value.initialState, context: compiled.value.initialContext, transitions: GENESIS_TRANSITIONS };

    const result = await runDagStateful(dag, null, makeCtx(), { jobLike: innerJob });
    expect(result.ok).toBe(true);

    // At least one write happened, and every write's context lacks dag + incomingByNode.
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snap of snapshots) {
      expect("dag" in snap.context).toBe(false);
      expect("incomingByNode" in snap.context).toBe(false);
    }
  });

  it("checkpoint is NOT written when state is failed (FR-005)", async () => {
    const dag = makeDag({
      nodes: [
        makeNode("a", {
          run: async () => err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "a" as NodeId, message: "boom" }),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }],
      // defaultRetryLimit = 0 => fails immediately
    });

    const compiled = compileDagToMachine(dag, null);
    if (!compiled.ok) throw new Error("compile failed in test setup");
    const { initialContext, initialState } = compiled.value;
    const job = createInMemoryJob({ state: initialState, context: initialContext });

    const result = await runDagStateful(dag, null, makeCtx(), { jobLike: job });
    expect(result.ok).toBe(false);

    // The job's persisted state should NOT be "failed" — it should be the last
    // successfully checkpointed state (the initial state or the last non-failed state)
    // In this case, we may have checkpointed "running" but not "failed"
    expect(job.data.state.kind).not.toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// 15. Sequential human reviews (multiple HITL nodes in same wave, FR-028)
// ---------------------------------------------------------------------------

describe("runDagStateful — sequential human reviews (FR-028)", () => {
  it("two humanReview nodes in same wave are reviewed in ascending id order", async () => {
    const reviewOrder: string[] = [];

    const dag = makeDag({
      nodes: [
        makeNode("z-node", {
          humanReview: { prompt: "Review Z" },
          run: async () => ok("z-out"),
        }),
        makeNode("a-node", {
          humanReview: { prompt: "Review A" },
          run: async () => ok("a-out"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "z-node" }, { from: DAG_INPUT, to: "a-node" }],
      outputNodeId: "a-node",
    });

    const onHumanReview = async (req: { nodeId: string; output: unknown; prompt: string }): Promise<HumanAction> => {
      reviewOrder.push(req.nodeId);
      return { kind: "approve" };
    };

    const result = await runDagStateful(dag, null, makeCtx(), { onHumanReview });
    expect(result.ok).toBe(true);

    // "a-node" < "z-node" lexicographically — should be reviewed first
    expect(reviewOrder[0]).toBe("a-node");
    expect(reviewOrder[1]).toBe("z-node");
  });
});

// ---------------------------------------------------------------------------
// 16. Cycle detection
// ---------------------------------------------------------------------------

describe("runDagStateful — cycle detection", () => {
  it("cyclic DAG returns FrameworkError without throwing", async () => {
    const dag = makeDag({
      nodes: [makeNode("a"), makeNode("b")],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("cycle-detected");
    }
  });

  it("cyclic DAG emits balanced run-start/run-end observer events", async () => {
    const observer = new RecordingObserver();
    const ctx = { ...makeCtx(), observer };

    const dag = makeDag({
      nodes: [makeNode("a"), makeNode("b")],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    });

    const result = await runDagStateful(dag, null, ctx);
    expect(result.ok).toBe(false);

    const types = observer.events.map((e) => e.type);
    expect(types).toContain("run-start");
    const runEnd = observer.events.find((e) => e.type === "run-end");
    expect(runEnd && "status" in runEnd ? runEnd.status : undefined).toBe("error");
  });

  it.each([
    ["an unknown node key", { no_such_node: 2 }],
    ["a negative count", { a: -1 }],
    ["a fractional count", { a: 1.5 }],
  ] as const)(
    "invalid opts.retryLimits (%s) still emits a balanced run-start/run-end pair",
    async (_label, retryLimits) => {
      // The pre-flight failure that used to be INVISIBLE. `withRetryLimits` ran
      // before `beginRunTelemetry`, so a misconfigured retry override returned
      // its Err having emitted nothing at all — no run-start, no run-end, no
      // error. From a monitoring seat the run had never been attempted. Its two
      // sibling pre-flight failures (minting snapshot, capability check) both
      // emit the pair, and so does the cyclic-DAG case directly above; this is
      // the same invariant, and it is only worth anything if it holds on EVERY
      // pre-flight path rather than most of them.
      const observer = new RecordingObserver();
      const ctx = { ...makeCtx(), observer };
      const dag = makeDag({
        nodes: [makeNode("a")],
        edges: [{ from: DAG_INPUT, to: "a" }],
        outputNodeId: "a",
      });

      const result = await runDagStateful(dag, null, ctx, { retryLimits });

      expect(result.ok).toBe(false);
      const types = observer.events.map((e) => e.type);
      expect(types).toContain("run-start");
      const runEnd = observer.events.find((e) => e.type === "run-end");
      expect(runEnd && "status" in runEnd ? runEnd.status : undefined).toBe("error");
      // Exactly one of each — a balanced PAIR, not a run-start with two ends.
      expect(types.filter((t) => t === "run-start").length).toBe(1);
      expect(types.filter((t) => t === "run-end").length).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------
// 17. Per-node retry limit overrides default
// ---------------------------------------------------------------------------

describe("runDagStateful — per-node retry limits", () => {
  it("per-node retryLimits overrides defaultRetryLimit", async () => {
    let aAttempts = 0;
    let bAttempts = 0;

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          retry: { backoffMs: [0], jitterRatio: 0 },
          run: async () => {
            aAttempts++;
            if (aAttempts < 3) return err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "a" as NodeId, message: "t" });
            return ok("a-ok");
          },
        }),
        makeNode("b", {
          retry: { backoffMs: [0], jitterRatio: 0 },
          run: async () => {
            bAttempts++;
            return ok("b-ok");
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: "a", to: "b" }],
      defaultRetryLimit: 1, // default: 1 retry
      retryLimits: { a: 5 }, // node "a" gets 5 retries
    });

    const result = await runDagStateful(dag, null, makeCtx());
    expect(result.ok).toBe(true);
    expect(aAttempts).toBe(3); // 1 initial + 2 retries
    expect(bAttempts).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 18. onHumanReview throws — structured node-crash + node-error observer event
// ---------------------------------------------------------------------------

describe("runDagStateful — onHumanReview throws", () => {
  it("onHumanReview throw (0 retries) => err(retry-exhausted) with nodeId + node-error observer event", async () => {
    const nodeErrorEvents: string[] = [];
    const observer = {
      observe(e: { type: string; nodeId?: string }) {
        if (e.type === "node-error" && e.nodeId !== undefined) nodeErrorEvents.push(e.nodeId);
      },
    };

    const dag = makeDag({
      nodes: [
        makeNode("review-node", {
          humanReview: { prompt: "Please review" },
          run: async () => ok("node-output"),
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "review-node" }],
      // defaultRetryLimit = 0 => immediately terminal on hook crash
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => {
      throw new Error("hook exploded");
    };

    const ctx: NodeContext = { ...makeCtx(), observer };
    const result = await runDagStateful(dag, null, ctx, { onHumanReview });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("retry-exhausted");
      if (result.error.kind === "retry-exhausted") {
        expect(result.error.nodeId).toBe(N("review-node"));
        expect(result.error.lastError).toBe("hook exploded");
        expect(result.error.rootErrorKind).toBe("node-crash");
      }
    }
    expect(nodeErrorEvents).toContain("review-node");
  });

  it("hook fails twice then succeeds: node.run called once, hook called 3 times, final result ok", async () => {
    // FR-084 regression guard: hook retries MUST NOT re-run the node.
    let nodeRunCount = 0;
    let hookCallCount = 0;
    const nodeErrorEvents: string[] = [];

    const observer = {
      observe(e: { type: string; nodeId?: string }) {
        if (e.type === "node-error" && e.nodeId !== undefined) nodeErrorEvents.push(e.nodeId);
      },
    };

    const dag = makeDag({
      nodes: [
        makeNode("review-node", {
          humanReview: { prompt: "Please review" },
          retry: { backoffMs: [0, 0, 0], jitterRatio: 0 }, // no delay in tests
          run: async () => {
            nodeRunCount++;
            return ok("node-output");
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "review-node" }],
      defaultRetryLimit: 3, // allow up to 3 hook retries
    });

    const onHumanReview = async (_req: unknown): Promise<HumanAction> => {
      hookCallCount++;
      if (hookCallCount < 3) {
        throw new Error(`hook crash #${hookCallCount}`);
      }
      return { kind: "approve" };
    };

    const ctx: NodeContext = { ...makeCtx(), observer };
    const result = await runDagStateful(dag, null, ctx, { onHumanReview });

    // Final result should be ok (hook recovered on 3rd call)
    expect(result.ok).toBe(true);

    // node.run MUST have been called only once — hook retries do not re-execute the node
    expect(nodeRunCount).toBe(1);

    // hook was called 3 times (2 crashes + 1 success)
    expect(hookCallCount).toBe(3);

    // node-error observer events were emitted for each hook crash
    expect(nodeErrorEvents.filter((id) => id === "review-node")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 19. runWave retry — sibling A should not re-run when B fails then succeeds (M2)
// ---------------------------------------------------------------------------

describe("runDagStateful — runWave partial output staleness (M2)", () => {
  it("wave [A, B]: A succeeds, B fails then succeeds — A.run called exactly once", async () => {
    let aRunCount = 0;
    let bRunCount = 0;

    const dag = makeDag({
      nodes: [
        makeNode("a", {
          retry: { backoffMs: [0], jitterRatio: 0 },
          run: async () => {
            aRunCount++;
            return ok("a-out");
          },
        }),
        makeNode("b", {
          retry: { backoffMs: [0], jitterRatio: 0 },
          run: async () => {
            bRunCount++;
            if (bRunCount < 2) {
              return err({ kind: "node-crash" as const, retriability: "retriable" as const, nodeId: "b" as NodeId, message: "b transient" });
            }
            return ok("b-out");
          },
        }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: DAG_INPUT, to: "b" }],
      defaultRetryLimit: 1,
    });

    const result = await runDagStateful(dag, null, makeCtx());

    expect(result.ok).toBe(true);
    // A succeeded on the first wave run and must NOT be re-executed on B's retry.
    expect(aRunCount).toBe(1);
    // B ran twice: first failure + one retry
    expect(bRunCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Park seam (LC-3, AD-13): a parked run is a durable halt, not an end
// ---------------------------------------------------------------------------

describe("runDagStatefulOutcome — park seam", () => {
  const reauthorization: FrameworkError = {
    kind: "authority-unavailable",
    scope: "dynamics:accounts.read",
    agentClientId: "agent-park",
    cause: { kind: "reauthorization-required", reason: "custody-expired" },
  };
  const parkOnAuthority = (e: FrameworkError): e is Extract<FrameworkError, { kind: "authority-unavailable" }> =>
    e.kind === "authority-unavailable";

  const refusedDag = () =>
    makeDag({
      nodes: [
        makeNode("a", { run: async () => ok("a-out") }),
        makeNode("b", { run: async () => err(reauthorization) }),
      ],
      edges: [{ from: DAG_INPUT, to: "a" }, { from: DAG_INPUT, to: "b" }],
    });

  it("parks under the in-memory job: the outcome names the node and carries the guard-narrowed error", async () => {
    const outcome = await runDagStatefulOutcome(refusedDag(), null, makeCtx(), { parkOn: parkOnAuthority });
    expect(outcome).toEqual({ ok: true, value: { kind: "parked", nodeId: N("b"), error: reauthorization } });
    if (outcome.ok && outcome.value.kind === "parked") {
      expect(outcome.value.error.scope).toBe("dynamics:accounts.read");
    }
  });

  it("a parked run emits run-start but no run-end: the run resumes under the same id", async () => {
    const observer = new RecordingObserver();
    await runDagStatefulOutcome(refusedDag(), null, { ...makeCtx(), observer }, { parkOn: parkOnAuthority });
    const types = observer.events.map((e) => e.type);
    expect(types).toContain("run-start");
    expect(types).not.toContain("run-end");
  });

  it("without parkOn the same failure is terminal and emits a balanced run-end", async () => {
    const observer = new RecordingObserver();
    const outcome = await runDagStatefulOutcome(refusedDag(), null, { ...makeCtx(), observer });
    expect(outcome).toEqual({ ok: false, error: reauthorization });
    expect(observer.events.map((e) => e.type)).toContain("run-end");
  });

  it("the flat runDagStateful maps a parked run to err with the parked error", async () => {
    const result = await runDagStateful(refusedDag(), null, makeCtx(), { parkOn: parkOnAuthority });
    expect(result).toEqual({ ok: false, error: reauthorization });
  });
});
