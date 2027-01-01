// Pure DAG transition function (FR-021). `.exhaustive()` over phase × event makes
// an unhandled new DagPhase.kind or DagEvent.type a compile error.

import { match, P } from "ts-pattern";
import type { DagPhase, DagEvent, DagMachineContextPersisted, HumanGatePayload } from "./types.js";
import { handleWaveDone } from "./wave-resolution.js";
import { handleNodeFailed, handleHookCrash } from "./retry-policy.js";
import { withPartialOutputs } from "./partial-outputs.js";
import { handleHumanResponse } from "./human-resolution.js";
import { EXECUTOR_NODE_ID } from "./types.js";
import type { Confidence } from "../types/confidence.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { Witness } from "../types/witness.js";

type TransitionResult = { state: DagPhase; context: DagMachineContextPersisted };
const stay = (phase: DagPhase, ctx: DagMachineContextPersisted): TransitionResult => ({ state: phase, context: ctx });

// Rebuild a gate phase from the shared `HumanGatePayload`, dropping any extra
// fields (e.g. `retrying-hook`'s retry bookkeeping).
const asAwaitingHuman = (p: HumanGatePayload): Extract<DagPhase, { kind: "awaiting-human" }> => ({
  kind: "awaiting-human",
  nodeId: p.nodeId,
  output: p.output,
  prompt: p.prompt,
  pendingReviews: p.pendingReviews,
  wave: p.wave,
});
const asSuspended = (p: HumanGatePayload): Extract<DagPhase, { kind: "suspended" }> => ({
  kind: "suspended",
  nodeId: p.nodeId,
  output: p.output,
  prompt: p.prompt,
  pendingReviews: p.pendingReviews,
  wave: p.wave,
});

/** The phases that execute a wave (LC-3). */
const WAVE_PHASES = ["running", "retrying", "parked"] as const;

const mergeConfidence = (
  ctx: DagMachineContextPersisted,
  values: ReadonlyMap<NodeId, Confidence | null> | undefined,
): DagMachineContextPersisted =>
  !values || values.size === 0 ? ctx : { ...ctx, confidenceByNode: new Map([...ctx.confidenceByNode, ...values]) };

/** Replace durable freshness projections when an executor event carries them. */
const mergeFreshnessProgress = (
  ctx: DagMachineContextPersisted,
  values: {
    readonly priorWitnesses?: ReadonlyMap<string, Witness>;
    readonly freshnessCompletedNodeIds?: ReadonlySet<NodeId>;
  },
): DagMachineContextPersisted => {
  if (values.priorWitnesses === undefined && values.freshnessCompletedNodeIds === undefined) {
    return ctx;
  }
  return {
    ...ctx,
    priorWitnesses: values.priorWitnesses === undefined
      ? ctx.priorWitnesses
      : new Map(values.priorWitnesses),
    freshnessCompletedNodeIds: values.freshnessCompletedNodeIds === undefined
      ? ctx.freshnessCompletedNodeIds
      : new Set(values.freshnessCompletedNodeIds),
  };
};

const executorCrash = (event: { error: string; retriable: boolean }, ctx: DagMachineContextPersisted): TransitionResult => ({
  state: {
    kind: "failed",
    error: {
      kind: "node-crash",
      nodeId: EXECUTOR_NODE_ID,
      message: event.error,
      retriability: event.retriable ? "retriable" : "non-retriable",
    },
  },
  context: ctx,
});

const hookCrash = (gate: HumanGatePayload, error: FrameworkError, ctx: DagMachineContextPersisted): TransitionResult =>
  handleHookCrash(gate.nodeId, gate.output, gate.prompt, error, ctx, gate.pendingReviews, gate.wave);

const humanResponded = (
  gate: Extract<DagPhase, { kind: "awaiting-human" }>,
  e: Extract<DagEvent, { type: "human-responded" }>,
  ctx: DagMachineContextPersisted,
): TransitionResult =>
  handleHumanResponse(
    gate,
    e.action,
    ctx,
    "rerouteActiveSet" in e ? e.rerouteActiveSet : undefined,
    "editRouting" in e ? e.editRouting : undefined,
  );

/** The gate phases: `suspended` accepts the same events as `awaiting-human` on resume (ADR-0060). */
const GATE_PHASES = ["awaiting-human", "suspended", "retrying-hook"] as const;
const GATE_PHASE_KINDS: ReadonlySet<DagPhase["kind"]> = new Set(GATE_PHASES);

/** Whether a run in `phase` stands at a human gate, its decision in or not. */
export const isGatePhase = (phase: DagPhase): boolean => GATE_PHASE_KINDS.has(phase.kind);

const gateExecutorCrash = (
  gate: HumanGatePayload,
  event: Extract<DagEvent, { type: "executor-error" }>,
  ctx: DagMachineContextPersisted,
): TransitionResult => {
  const error = {
    kind: "node-crash" as const,
    nodeId: gate.nodeId,
    retriability: event.retriable ? "retriable" as const : "non-retriable" as const,
    message: event.error,
  };
  return hookCrash(gate, error, ctx);
};

/** FR-021 pure transition; FR-026..FR-033 retry, sequential HITL, approve/reject/reroute/abort. */
export const dagTransition = (
  phase: DagPhase,
  event: DagEvent,
  ctx: DagMachineContextPersisted,
): TransitionResult =>
  match([phase, event] as const)
    // ─── FR-033: abort from any non-terminal state ──────────────────────
    .with([{ kind: P.not(P.union("succeeded", "failed")) }, { type: "abort" }], ([, e]) => ({
      state: { kind: "failed" as const, error: { kind: "aborted" as const, reason: e.reason } },
      context: ctx,
    }))

    // ─── pending ────────────────────────────────────────────────────────
    .with([{ kind: "pending" }, { type: "start" }], () => ({
      state: { kind: "running" as const, wave: 0 },
      context: ctx,
    }))
    .with([{ kind: "pending" }, P._], ([p]) => stay(p, ctx))

    // ─── wave execution (`running` / `retrying` / `parked`) ─────────────
    // LC-3: `parked` accepts exactly the running/retrying events, so a resumed
    // parked wave re-runs as a retry does (the executor skips only the delay).
    .with([{ kind: P.union(...WAVE_PHASES) }, { type: "wave-done" }], ([, e]) => {
      const updatedCtx = mergeConfidence(
        mergeFreshnessProgress(ctx, e),
        e.confidenceValues,
      );
      return handleWaveDone(e.wave, e.outputs, updatedCtx, e.routingDecisions);
    })
    .with([{ kind: P.union(...WAVE_PHASES) }, { type: "node-failed" }], ([p, e]) => {
      const updatedCtx = mergeFreshnessProgress(ctx, e);
      return handleNodeFailed(
        p.wave,
        e.nodeId,
        e.error,
        updatedCtx,
        e.partialOutputs,
        e.coFailedNodeIds,
        e.coFailedFailures,
      );
    })
    // AD-13: park at the node. Completed siblings are carried so a resume
    // does not re-run them; the retry budget is untouched (a park is not a retry).
    .with([{ kind: P.union(...WAVE_PHASES) }, { type: "node-parked" }], ([p, e]) => ({
      state: { kind: "parked" as const, wave: p.wave, nodeId: e.nodeId, error: e.error },
      context: withPartialOutputs(ctx, e.partialOutputs),
    }))
    .with(
      [{ kind: P.union(...WAVE_PHASES) }, { type: "executor-error" }],
      ([, e]) => executorCrash(e, ctx),
    )
    .with([{ kind: P.union(...WAVE_PHASES) }, P._], ([p]) => stay(p, ctx))

    // ─── gates (awaiting-human / suspended / retrying-hook) ─────────────
    // Every gate event is guarded on the gate's node id.
    .with([{ kind: "awaiting-human" }, { type: "human-responded" }], ([p, e]) =>
      e.nodeId === p.nodeId ? humanResponded(p, e, ctx) : stay(p, ctx))
    .with([{ kind: P.union("suspended", "retrying-hook") }, { type: "human-responded" }], ([p, e]) =>
      e.nodeId === p.nodeId ? humanResponded(asAwaitingHuman(p), e, ctx) : stay(p, ctx))
    // FR-084: hook crash retry.
    .with([{ kind: P.union(...GATE_PHASES) }, { type: "node-failed" }], ([p, e]) =>
      e.nodeId === p.nodeId ? hookCrash(p, e.error, ctx) : stay(p, ctx))
    .with(
      [{ kind: P.union(...GATE_PHASES) }, { type: "executor-error" }],
      ([p, e]) => gateExecutorCrash(p, e, ctx),
    )
    // ADR-0060: the hook returned `pending` → park durably.
    .with([{ kind: P.union("awaiting-human", "retrying-hook") }, { type: "human-suspend" }], ([p, e]) =>
      stay(e.nodeId === p.nodeId ? asSuspended(p) : p, ctx))
    // Resumed but still no decision: re-suspend unconditionally. The unchanged
    // state is still a committed transition (the kernel keys events by ordinal).
    .with([{ kind: "suspended" }, { type: "human-suspend" }], ([p]) => stay(p, ctx))
    .with([{ kind: P.union(...GATE_PHASES) }, P._], ([p]) => stay(p, ctx))

    // ─── terminal states (abort included) ───────────────────────────────
    .with([{ kind: P.union("succeeded", "failed") }, P._], ([p]) => stay(p, ctx))

    .exhaustive();
