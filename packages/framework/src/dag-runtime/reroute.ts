// Pure precomputation of the active-node set after a human-review reroute, so
// the transition layer never evaluates predicates. Fail-closed: an invalid
// target or a malformed predicate is an error, never a fallback to the current set.

import { match } from "ts-pattern";
import type { DagMachineContext, DagEvent, HumanAction } from "./types.js";
import type { NodeId } from "../types/ids.js";
import type { FrameworkError } from "../types/errors.js";
import { isConditionalEdge } from "../types/dag.js";
import { decideRoute } from "./routing.js";
import { expandActive, seedInitialActiveSet } from "../shared/topology.js";
import { waveIndexByNodeId } from "./wave-resolution.js";

type RerouteResult =
  | { readonly kind: "ok"; readonly activeSet: ReadonlySet<NodeId> }
  | { readonly kind: "invalid-target"; readonly targetNodeId: NodeId }
  | { readonly kind: "outdated-output"; readonly nodeId: NodeId; readonly targetNodeId: NodeId }
  | {
      readonly kind: "predicate-malformed";
      readonly nodeId: NodeId;
      readonly message: string;
    };

/** A kept output of another shape that the reroute would have read again: by a node that runs again, or by a predicate. */
const outdatedInputOf = (
  { outdatedOutputNodeIds = new Set(), outgoingByNode }: DagMachineContext,
  beforeTargetWave: (nodeId: NodeId) => boolean,
): NodeId | undefined =>
  [...outdatedOutputNodeIds].find((nodeId) =>
    beforeTargetWave(nodeId) &&
    (outgoingByNode.get(nodeId) ?? []).some((edge) => isConditionalEdge(edge) || !beforeTargetWave(edge.to)));

const computeRerouteActiveSet = (
  targetNodeId: NodeId,
  machineCtx: DagMachineContext,
): RerouteResult => {
  const targetWave = machineCtx.waves.findIndex((w) => w.includes(targetNodeId));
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

  let reseededActive = seedInitialActiveSet(machineCtx.dag);
  for (let w = 0; w < targetWave; w++) {
    for (const nodeId of machineCtx.waves[w] ?? []) {
      if (!reseededActive.has(nodeId)) continue;
      if (!survivingOutputs.has(nodeId)) continue;
      const outgoing = machineCtx.outgoingByNode.get(nodeId) ?? [];
      if (!outgoing.some(isConditionalEdge)) continue;
      const upstreamConfidence = machineCtx.confidenceByNode.get(nodeId) ?? null;
      const decision = decideRoute(nodeId, survivingOutputs.get(nodeId), outgoing, upstreamConfidence);
      if (decision.kind === "predicate-malformed") return { kind: "predicate-malformed", nodeId, message: decision.message };
      reseededActive = expandActive(machineCtx.unconditionalAdj, reseededActive, decision.chosenTargets);
    }
  }
  return { kind: "ok", activeSet: reseededActive };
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
  // An unknown target is the reviewed node's fault; the others are the upstream node's.
  const blame = match(result)
    .returnType<{ readonly nodeId: NodeId; readonly message: string }>()
    .with({ kind: "invalid-target" }, ({ targetNodeId }) =>
      ({ nodeId: event.nodeId, message: `reroute target '${targetNodeId}' not found in DAG waves` }))
    .with({ kind: "outdated-output" }, ({ nodeId, targetNodeId }) => ({
      nodeId,
      message: `cannot reroute to '${targetNodeId}': it would read what '${nodeId}' returned before its output schema changed. Reroute to '${nodeId}' or an earlier node`,
    }))
    .with({ kind: "predicate-malformed" }, ({ nodeId, message }) =>
      ({ nodeId, message: `reroute active-set computation hit malformed predicate on node '${nodeId}': ${message}` }))
    .exhaustive();
  return {
    kind: "err",
    nodeId: event.nodeId,
    error: { kind: "node-crash", nodeId: blame.nodeId, retriability: "non-retriable", message: blame.message },
  };
};
