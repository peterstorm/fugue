// Pure precomputation of the active-node set after a human-review reroute, so
// the transition layer never evaluates predicates. Fail-closed: an invalid
// target or a malformed predicate is an error, never a fallback to the current set.

import { match } from "ts-pattern";
import type { DagMachineContext, DagEvent, HumanAction, HumanEditRouting } from "./types.js";
import type { NodeId } from "../types/ids.js";
import type { FrameworkError } from "../types/errors.js";
import { isConditionalEdge } from "../types/dag.js";
import type { Confidence } from "../types/confidence.js";
import { decideRoute } from "./routing.js";
import { expandActive, seedInitialActiveSet } from "../shared/topology.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { waveIndexByNodeId, waveIndexOf } from "./wave-resolution.js";
import { changedReadOnlyField } from "./human-edit.js";

type RerouteResult =
  | { readonly kind: "ok"; readonly activeSet: ReadonlySet<NodeId> }
  | { readonly kind: "invalid-target"; readonly targetNodeId: NodeId }
  | { readonly kind: "outdated-output"; readonly nodeId: NodeId; readonly targetNodeId: NodeId }
  | {
      readonly kind: "predicate-malformed";
      readonly nodeId: NodeId;
      readonly message: string;
    };

/** An outdated output that the reroute would have read again: by a node that runs again, or by a predicate. */
const outdatedInputOf = (
  { outdatedOutputs = new Map(), outgoingByNode }: DagMachineContext,
  beforeTargetWave: (nodeId: NodeId) => boolean,
): NodeId | undefined =>
  [...outdatedOutputs.keys()].find((nodeId) =>
    beforeTargetWave(nodeId) &&
    (outgoingByNode.get(nodeId) ?? []).some((edge) => isConditionalEdge(edge) || !beforeTargetWave(edge.to)));

type ReplayResult =
  | { readonly kind: "ok"; readonly activeSet: ReadonlySet<NodeId> }
  | { readonly kind: "predicate-malformed"; readonly nodeId: NodeId; readonly message: string };

/**
 * Replay the active set from the seed through `throughWave` (inclusive), using
 * stored outputs and confidence values. `edit` overrides one node's output and
 * confidence for `approve-with-edit`; no predicate runs in the transition layer.
 */
const replayRoutes = (
  machineCtx: DagMachineContext,
  outputs: ReadonlyMap<NodeId, unknown>,
  throughWave: number,
  confidenceOf: (nodeId: NodeId) => Confidence | null,
  edit?: { readonly nodeId: NodeId; readonly newOutput: unknown; readonly confidence: Confidence | null },
): ReplayResult => {
  let active = seedInitialActiveSet(machineCtx.dag);
  const lastWave = Math.min(throughWave, machineCtx.waves.length - 1);
  for (let w = 0; w <= lastWave; w++) {
    for (const nodeId of machineCtx.waves[w] ?? []) {
      if (!active.has(nodeId)) continue;
      const outgoing = machineCtx.outgoingByNode.get(nodeId) ?? [];
      if (!outgoing.some(isConditionalEdge)) continue;
      let output: unknown;
      let confidence: Confidence | null;
      if (edit !== undefined && edit.nodeId === nodeId) {
        output = edit.newOutput;
        confidence = edit.confidence;
      } else {
        if (!outputs.has(nodeId)) continue;
        output = outputs.get(nodeId);
        confidence = confidenceOf(nodeId);
      }
      const decision = decideRoute(nodeId, output, outgoing, confidence);
      if (decision.kind === "predicate-malformed") {
        return { kind: "predicate-malformed", nodeId: decision.fromNodeId, message: decision.message };
      }
      active = expandActive(machineCtx.unconditionalAdj, active, decision.chosenTargets);
    }
  }
  return { kind: "ok", activeSet: active };
};

const computeRerouteActiveSet = (
  targetNodeId: NodeId,
  machineCtx: DagMachineContext,
): RerouteResult => {
  const targetWave = waveIndexOf(machineCtx, targetNodeId);
  if (targetWave === -1) {
    return { kind: "invalid-target", targetNodeId };
  }

  const waveByNodeId = waveIndexByNodeId(machineCtx);
  const beforeTargetWave = (nodeId: NodeId): boolean =>
    (waveByNodeId.get(nodeId) ?? -1) < targetWave;

  const outdated = outdatedInputOf(machineCtx, beforeTargetWave);
  if (outdated !== undefined) return { kind: "outdated-output", nodeId: outdated, targetNodeId };

  const survivingOutputs = new Map(
    [...machineCtx.outputs].filter(([nodeId]) => beforeTargetWave(nodeId)),
  );
  const replay = replayRoutes(
    machineCtx,
    survivingOutputs,
    targetWave - 1,
    (nodeId) => machineCtx.confidenceByNode.get(nodeId) ?? null,
  );
  if (replay.kind === "predicate-malformed") return replay;
  // A reroute may target a branch earlier routing pruned: it becomes active,
  // together with the unconditional closure that follows it.
  return {
    kind: "ok",
    activeSet: expandActive(machineCtx.unconditionalAdj, replay.activeSet, [targetNodeId]),
  };
};

type EditRoutingResult =
  | { readonly kind: "ok"; readonly routing: HumanEditRouting }
  | { readonly kind: "err"; readonly error: FrameworkError };

const computeEditRouting = (
  nodeId: NodeId,
  newOutput: unknown,
  machineCtx: DagMachineContext,
): EditRoutingResult => {
  const nodeDef = machineCtx.nodeById.get(nodeId);
  if (nodeDef === undefined) {
    return {
      kind: "err",
      error: {
        kind: "node-crash",
        nodeId,
        retriability: "non-retriable",
        message: `approve-with-edit: node '${nodeId}' not found in DAG`,
      },
    };
  }
  const outputCheck = nodeDef.outputSchema.safeParse(newOutput);
  if (!outputCheck.success) {
    return {
      kind: "err",
      error: {
        kind: "validation",
        nodeId,
        message: `approve-with-edit output failed schema for node '${nodeId}': ${outputCheck.error.message}`,
      },
    };
  }
  const changed = changedReadOnlyField(nodeDef.humanReview?.readOnlyFields, machineCtx.outputs.get(nodeId), newOutput);
  if (changed !== undefined) {
    return {
      kind: "err",
      error: {
        kind: "validation",
        nodeId,
        message: `approve-with-edit cannot change read-only field '${changed}' for node '${nodeId}'`,
      },
    };
  }
  const editWave = waveIndexOf(machineCtx, nodeId);
  if (editWave === -1) {
    return {
      kind: "err",
      error: {
        kind: "node-crash",
        nodeId,
        retriability: "non-retriable",
        message: `approve-with-edit: node '${nodeId}' not found in DAG waves`,
      },
    };
  }
  let confidence: Confidence | null | undefined;
  if (nodeDef.confidence.mode === "value") {
    try {
      confidence = nodeDef.confidence.extract(newOutput);
    } catch (caught) {
      return {
        kind: "err",
        error: {
          kind: "node-crash",
          nodeId,
          retriability: "non-retriable",
          message: `confidence.extract failed for node '${nodeId}': ${safeErrorMessage(caught)}`,
        },
      };
    }
  }
  const outgoing = machineCtx.outgoingByNode.get(nodeId) ?? [];
  if (!outgoing.some(isConditionalEdge)) {
    return {
      kind: "ok",
      routing: {
        activeNodeIds: machineCtx.activeNodeIds,
        ...(confidence !== undefined ? { confidence } : {}),
      },
    };
  }
  const replay = replayRoutes(
    machineCtx,
    machineCtx.outputs,
    editWave,
    (id) => machineCtx.confidenceByNode.get(id) ?? null,
    { nodeId, newOutput, confidence: confidence ?? null },
  );
  if (replay.kind === "predicate-malformed") {
    return {
      kind: "err",
      error: { kind: "predicate-malformed", nodeId: replay.nodeId, message: replay.message },
    };
  }
  return {
    kind: "ok",
    routing: {
      activeNodeIds: replay.activeSet,
      ...(confidence !== undefined ? { confidence } : {}),
    },
  };
};

/** A `DagEvent` before `enrichHumanRespondedEvent` attaches the mandatory `rerouteActiveSet`. */
export type UnenrichedDagEvent =
  | Exclude<DagEvent, { type: "human-responded" }>
  | { readonly type: "human-responded"; readonly nodeId: NodeId; readonly action: HumanAction };

/** Attach `rerouteActiveSet` to a reroute `human-responded` event, or fail with a `FrameworkError`. */
export const enrichHumanRespondedEvent = (
  event: UnenrichedDagEvent,
  machineCtx: DagMachineContext,
):
  | { readonly kind: "ok"; readonly event: DagEvent }
  | { readonly kind: "err"; readonly nodeId: NodeId; readonly error: FrameworkError } => {
  if (event.type !== "human-responded") return { kind: "ok", event };
  if (event.action.kind === "approve-with-edit") {
    const result = computeEditRouting(event.nodeId, event.action.newOutput, machineCtx);
    if (result.kind === "err") return { kind: "err", nodeId: event.nodeId, error: result.error };
    return {
      kind: "ok",
      event: { type: "human-responded", nodeId: event.nodeId, action: event.action, editRouting: result.routing },
    };
  }
  if (event.action.kind !== "reroute") {
    // Non-reroute actions need no enrichment; rebuild explicitly so the
    // narrowed `action` type satisfies the non-reroute `DagEvent` variant.
    return {
      kind: "ok",
      event: { type: "human-responded", nodeId: event.nodeId, action: event.action },
    };
  }
  const rerouteAction = event.action;
  const result = computeRerouteActiveSet(rerouteAction.targetNodeId, machineCtx);
  if (result.kind === "ok") {
    return {
      kind: "ok",
      event: { type: "human-responded", nodeId: event.nodeId, action: rerouteAction, rerouteActiveSet: result.activeSet },
    };
  }
  // An unknown target is `invalid-reroute`; the others blame the upstream node.
  const error = match(result)
    .returnType<FrameworkError>()
    .with({ kind: "invalid-target" }, ({ targetNodeId }) => ({
      kind: "invalid-reroute",
      targetNodeId,
      message: `reroute target '${targetNodeId}' not found in DAG waves`,
    }))
    .with({ kind: "outdated-output" }, ({ nodeId, targetNodeId }) => ({
      kind: "node-crash",
      nodeId,
      retriability: "non-retriable",
      message: `cannot reroute to '${targetNodeId}': it would read what '${nodeId}' returned before its schema changed. Start a new run instead`,
    }))
    .with({ kind: "predicate-malformed" }, ({ nodeId, message }) => ({
      kind: "node-crash",
      nodeId,
      retriability: "non-retriable",
      message: `reroute active-set computation hit malformed predicate on node '${nodeId}': ${message}`,
    }))
    .exhaustive();
  return { kind: "err", nodeId: event.nodeId, error };
};
