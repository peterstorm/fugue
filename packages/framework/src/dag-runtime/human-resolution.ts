// Human-resolution helpers — approve / reject / reroute. Pure; no predicate evaluation.

import { match } from "ts-pattern";
import type { DagPhase, DagMachineContextPersisted, HumanAction, HumanEditRouting } from "./types.js";
import type { NodeId } from "../types/ids.js";
import { freshnessExecutionEpoch } from "../types/witness.js";
import { expandActive } from "../shared/topology.js";
import {
  type WaveDoneResult,
  advanceToNextWave,
  awaitReview,
  crashed,
  waveIndexByNodeId,
  waveIndexOf,
} from "./wave-resolution.js";

type AwaitingHuman = Extract<DagPhase, { kind: "awaiting-human" }>;

/** Apply an edited gate output and the routing state the executor precomputed for it. */
const withEditedOutput = (
  nodeId: NodeId,
  newOutput: unknown,
  ctx: DagMachineContextPersisted,
  editRouting: HumanEditRouting | undefined,
): DagMachineContextPersisted => {
  const outputs = new Map(ctx.outputs).set(nodeId, newOutput);
  if (editRouting === undefined) return { ...ctx, outputs };
  return {
    ...ctx,
    outputs,
    activeNodeIds: editRouting.activeNodeIds,
    ...(editRouting.confidence !== undefined
      ? { confidenceByNode: new Map(ctx.confidenceByNode).set(nodeId, editRouting.confidence) }
      : {}),
  };
};

/** FR-029..FR-032. */
export const handleHumanResponse = (
  currentState: AwaitingHuman,
  action: HumanAction,
  ctx: DagMachineContextPersisted,
  rerouteActiveSet?: ReadonlySet<NodeId>,
  editRouting?: HumanEditRouting,
): WaveDoneResult =>
  match(action)
    .with({ kind: "approve" }, () => resolveHumanApproved(currentState, ctx))
    .with({ kind: "approve-with-edit" }, ({ newOutput }) =>
      resolveHumanApproved(currentState, withEditedOutput(currentState.nodeId, newOutput, ctx, editRouting)))
    .with({ kind: "reject" }, ({ reason }): WaveDoneResult => ({
      state: { kind: "failed", error: { kind: "rejected", nodeId: currentState.nodeId, reason } },
      context: ctx,
    }))
    .with({ kind: "reroute" }, ({ targetNodeId }) =>
      handleReroute(currentState, targetNodeId, ctx, rerouteActiveSet))
    .exhaustive();

const invalidReroute = (targetNodeId: NodeId, message: string, ctx: DagMachineContextPersisted): WaveDoneResult => ({
  state: { kind: "failed", error: { kind: "invalid-reroute", targetNodeId, message } },
  context: ctx,
});

/**
 * FR-031 backward (or current-wave) reroute; FR-032 refuses forward ones. The
 * executor computes the reseeded active set (`rerouteActiveSet`), since the
 * transition layer never evaluates predicates (ADR-0029).
 */
const handleReroute = (
  currentState: AwaitingHuman,
  targetNodeId: NodeId,
  ctx: DagMachineContextPersisted,
  rerouteActiveSet?: ReadonlySet<NodeId>,
): WaveDoneResult => {
  const targetWave = waveIndexOf(ctx, targetNodeId);
  if (targetWave === -1) {
    return invalidReroute(targetNodeId, `Reroute target node '${targetNodeId}' not found in any wave`, ctx);
  }
  if (targetWave > currentState.wave) {
    return invalidReroute(targetNodeId, `Cannot reroute forward to wave ${targetWave} (current wave ${currentState.wave})`, ctx);
  }
  if (ctx.freshnessExecutionEpoch === Number.MAX_SAFE_INTEGER) {
    return {
      state: {
        kind: "failed",
        error: {
          kind: "node-crash",
          nodeId: currentState.nodeId,
          retriability: "non-retriable",
          message: "freshness execution epoch exhausted; reroute refused",
        },
      },
      context: ctx,
    };
  }

  const waveByNodeId = waveIndexByNodeId(ctx);
  const beforeTargetWave = (nodeId: NodeId): boolean => (waveByNodeId.get(nodeId) ?? -1) < targetWave;
  return {
    state: { kind: "running", wave: targetWave },
    context: {
      ...ctx,
      outputs: new Map([...ctx.outputs].filter(([nodeId]) => beforeTargetWave(nodeId))),
      retries: new Map([...ctx.retries].filter(([nodeId]) => beforeTargetWave(nodeId))),
      confidenceByNode: new Map([...ctx.confidenceByNode].filter(([nodeId]) => beforeTargetWave(nodeId))),
      // Completion proof survives only for work the reroute keeps.
      freshnessCompletedNodeIds: new Set([...ctx.freshnessCompletedNodeIds].filter(beforeTargetWave)),
      // A reroute is a new logical execution; bookkeeping retries keep this epoch.
      freshnessExecutionEpoch: freshnessExecutionEpoch(ctx.freshnessExecutionEpoch + 1),
      ...(ctx.outdatedOutputs !== undefined && {
        outdatedOutputs: new Map([...ctx.outdatedOutputs].filter(([nodeId]) => beforeTargetWave(nodeId))),
      }),
      // The target is forced active even when it sat on a branch the prior
      // routing pruned; its unconditional descendants come with it.
      activeNodeIds: expandActive(ctx.unconditionalAdj, rerouteActiveSet ?? ctx.activeNodeIds, [targetNodeId]),
    },
  };
};

/** FR-029: review the next pending node of this wave, or advance. */
const resolveHumanApproved = (
  currentState: AwaitingHuman,
  ctx: DagMachineContextPersisted,
): WaveDoneResult => {
  const [nextNodeId, ...rest] = currentState.pendingReviews;
  if (nextNodeId === undefined) return advanceToNextWave(currentState.wave, ctx);
  if (!ctx.humanReviewNodeIds.has(nextNodeId)) {
    return crashed(nextNodeId, `node '${nextNodeId}' in pendingReviews has no humanReview config`, ctx);
  }
  return awaitReview(nextNodeId, rest, currentState.wave, ctx);
};
