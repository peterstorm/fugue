// route-emission — after a wave succeeds, decide routes for nodes with
// conditional out-edges, emit route-decided / node-pruned, and return the
// decisions for the wave-done event.

import type { FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { Confidence } from "../types/confidence.js";
import type { DagEvent } from "./types.js";
import type { Decision } from "./routing.js";
import { decideRoute } from "./routing.js";
import { isConditionalEdge } from "../types/dag.js";
import { emit } from "./emit.js";
import type { PostWaveContext } from "./post-wave-context.js";
import { nodeErrorEmitter } from "./post-wave-context.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { expandActive } from "../shared/topology.js";

interface RoutingPhaseResult {
  readonly decisions: ReadonlyMap<NodeId, Decision>;
  /** Extracted confidence values, persisted into the transition context. */
  readonly confidenceValues: ReadonlyMap<NodeId, Confidence | null>;
  /** A malformed predicate or failed extraction short-circuits the wave. */
  readonly earlyFailure?: Extract<DagEvent, { type: "node-failed" }>;
}

export function emitRoutingDecisions(
  ctx: PostWaveContext,
  newOutputs: ReadonlyMap<NodeId, unknown>,
): RoutingPhaseResult {
  const { waveNodeIds, nodeMap, nodeCtx, machineCtx, dagId, nowFn } = ctx;
  const stamp = (): Date => new Date(nowFn());
  const routingDecisions = new Map<NodeId, Decision>();
  const confidenceValues = new Map<NodeId, Confidence | null>();
  const prunedCandidates: NodeId[] = [];

  const emitNodeError = nodeErrorEmitter(ctx);
  const fail = (nodeId: NodeId, display: string, error: FrameworkError): RoutingPhaseResult => {
    emitNodeError(nodeId, display, error);
    return { decisions: routingDecisions, confidenceValues, earlyFailure: { type: "node-failed", nodeId, error } };
  };

  for (const nodeId of waveNodeIds) {
    if (!newOutputs.has(nodeId)) continue;
    const outgoing = machineCtx.outgoingByNode.get(nodeId) ?? [];
    if (!outgoing.some(isConditionalEdge)) continue;

    const output = newOutputs.get(nodeId);

    // Predicates are `Predicate<unknown>` at runtime: re-check the output against
    // its schema so a wiring bug cannot hand a predicate the wrong shape.
    const nodeDef = nodeMap.get(nodeId);
    if (nodeDef) {
      const outputCheck = nodeDef.outputSchema.safeParse(output);
      if (!outputCheck.success) {
        const message = `output schema validation failed before predicate evaluation for node '${nodeId}': ${outputCheck.error.message}`;
        return fail(nodeId, message, { kind: "predicate-malformed", nodeId, message });
      }
    }

    let upstreamConfidence: Confidence | null = null;
    if (nodeDef && nodeDef.confidence.mode === "value") {
      try {
        upstreamConfidence = nodeDef.confidence.extract(newOutputs.get(nodeId));
      } catch (e) {
        const message = `confidence.extract failed for node '${nodeId}': ${safeErrorMessage(e)}`;
        return fail(nodeId, message, { kind: "node-crash", nodeId, retriability: "non-retriable", message });
      }
    }
    confidenceValues.set(nodeId, upstreamConfidence);

    const decision = decideRoute(nodeId, newOutputs.get(nodeId), outgoing, upstreamConfidence);
    if (decision.kind === "predicate-malformed") {
      return fail(nodeId, `predicate-malformed: ${decision.message}`,
        { kind: "predicate-malformed", nodeId: decision.fromNodeId, message: decision.message });
    }
    routingDecisions.set(nodeId, decision);
    emit(nodeCtx, {
      type: "route-decided",
      runId: nodeCtx.runId,
      dagId,
      fromNodeId: nodeId,
      chosenTargets: [...decision.chosenTargets],
      prunedTargets: [...decision.prunedTargets],
      defaultTaken: decision.defaultTaken,
      evidence: {
        upstreamOutput: newOutputs.get(nodeId),
        upstreamConfidence,
        predicateResults: decision.predicateResults,
        decidedAtMs: nowFn(),
      },
      timestamp: stamp(),
    });
    prunedCandidates.push(...decision.prunedTargets);
  }

  // A target one router pruned can stay active through another router's edge
  // (or an unconditional path); emit node-pruned only for targets the wave's
  // whole decision set leaves inactive, once per target.
  let nextActive = machineCtx.activeNodeIds ?? new Set<NodeId>();
  for (const decision of routingDecisions.values()) {
    if (decision.kind === "decided") {
      nextActive = expandActive(machineCtx.unconditionalAdj ?? new Map(), nextActive, decision.chosenTargets);
    }
  }
  const emittedPruned = new Set<NodeId>();
  for (const pruned of prunedCandidates) {
    if (nextActive.has(pruned) || emittedPruned.has(pruned)) continue;
    emittedPruned.add(pruned);
    emit(nodeCtx, {
      type: "node-pruned",
      runId: nodeCtx.runId,
      dagId,
      nodeId: pruned,
      reason: "branch-not-taken",
      timestamp: stamp(),
    });
  }

  return { decisions: routingDecisions, confidenceValues };
}
