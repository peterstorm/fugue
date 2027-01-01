// Wave-resolution helpers — wave scheduling, HITL bookkeeping, completion tracking. Pure.

import type { DagPhase, DagMachineContextPersisted } from "./types.js";
import { EXECUTOR_NODE_ID } from "./types.js";
import { expandActive } from "../shared/topology.js";
import type { Decision } from "./routing.js";
import type { NodeId } from "../types/ids.js";

export interface WaveDoneResult {
  readonly state: DagPhase;
  readonly context: DagMachineContextPersisted;
}

export const crashed = (nodeId: NodeId, message: string, context: DagMachineContextPersisted): WaveDoneResult => ({
  state: { kind: "failed", error: { kind: "node-crash", retriability: "retriable", nodeId, message } },
  context,
});

export const waveNodes = (ctx: DagMachineContextPersisted, wave: number): readonly NodeId[] =>
  ctx.waves[wave] ?? [];

/** Active subset of a wave (filters out pruned nodes). */
export const activeWaveNodes = (ctx: DagMachineContextPersisted, wave: number): readonly NodeId[] =>
  waveNodes(ctx, wave).filter((id) => ctx.activeNodeIds.has(id));

export const waveIndexByNodeId = (
  ctx: Pick<DagMachineContextPersisted, "waves">,
): ReadonlyMap<NodeId, number> => {
  const index = new Map<NodeId, number>();
  ctx.waves.forEach((ids, wave) => {
    for (const nodeId of ids) index.set(nodeId, wave);
  });
  return index;
};

/** The index of the wave that contains `nodeId`, or -1. */
export const waveIndexOf = (ctx: DagMachineContextPersisted, nodeId: NodeId): number =>
  ctx.waves.findIndex((w) => w.includes(nodeId));

/** The wave's active humanReview nodes in ascending node-id order (FR-028). */
export const collectHumanReviewQueue = (
  ctx: DagMachineContextPersisted,
  wave: number,
): readonly NodeId[] =>
  activeWaveNodes(ctx, wave)
    .filter((id) => ctx.humanReviewNodeIds.has(id))
    .sort() as NodeId[];

/**
 * The executor reported `wave-done` from `running` (FR-026..FR-029): merge
 * outputs, expand `activeNodeIds` along the decisions computed once during the
 * wave (ADR-0029: never re-evaluate predicates), then enter `awaiting-human`
 * for the first review node or advance.
 */
export const handleWaveDone = (
  wave: number,
  outputs: ReadonlyMap<NodeId, unknown>,
  ctx: DagMachineContextPersisted,
  routingDecisions: ReadonlyMap<NodeId, Decision>,
): WaveDoneResult => {
  const newOutputs = new Map([...ctx.outputs, ...outputs]);

  let nextActive = ctx.activeNodeIds;
  for (const nodeId of activeWaveNodes(ctx, wave)) {
    if (!newOutputs.has(nodeId)) continue;
    const provided = routingDecisions.get(nodeId);
    if (provided === undefined) continue;
    if (provided.kind === "predicate-malformed") {
      // Defensive: the executor fails malformed predicates as `node-failed`
      // before `wave-done`; a hand-crafted event still reaches terminal `failed`.
      return {
        state: {
          kind: "failed",
          error: { kind: "predicate-malformed", nodeId: provided.fromNodeId, message: provided.message },
        },
        context: { ...ctx, outputs: newOutputs },
      };
    }
    nextActive = expandActive(ctx.unconditionalAdj, nextActive, provided.chosenTargets);
  }

  const newCtx: DagMachineContextPersisted = { ...ctx, outputs: newOutputs, activeNodeIds: nextActive };
  const [firstNodeId, ...rest] = collectHumanReviewQueue(newCtx, wave);
  if (firstNodeId === undefined) return advanceToNextWave(wave, newCtx);

  return awaitReview(firstNodeId, rest, wave, newCtx);
};

/** Enter `awaiting-human` at `nodeId`, whose output (possibly `undefined`) is under review. */
export const awaitReview = (
  nodeId: NodeId,
  pendingReviews: readonly NodeId[],
  wave: number,
  ctx: DagMachineContextPersisted,
): WaveDoneResult => {
  const prompt = ctx.humanReviewPrompts.get(nodeId);
  if (prompt === undefined) return crashed(nodeId, `node '${nodeId}' missing humanReview prompt`, ctx);
  return {
    state: { kind: "awaiting-human", nodeId, output: ctx.outputs.get(nodeId), prompt, pendingReviews, wave },
    context: ctx,
  };
};

/**
 * The last active node with an output, walking back so a fully pruned final
 * wave doesn't strand the run. Ties inside a wave are resolved by node id, so
 * the result does not depend on node declaration order.
 */
const lastProducingNode = (ctx: DagMachineContextPersisted): NodeId | undefined => {
  for (let w = ctx.waves.length - 1; w >= 0; w--) {
    const found = (ctx.waves[w] ?? [])
      .filter((id) => ctx.activeNodeIds.has(id) && ctx.outputs.has(id))
      .sort()
      .at(-1);
    if (found !== undefined) return found;
  }
  return undefined;
};

export const advanceToNextWave = (
  currentWave: number,
  ctx: DagMachineContextPersisted,
): WaveDoneResult => {
  const nextWave = currentWave + 1;
  if (nextWave < ctx.waves.length) return { state: { kind: "running", wave: nextWave }, context: ctx };

  const outputNodeId = ctx.outputNodeId;
  if (outputNodeId !== undefined) {
    return ctx.outputs.has(outputNodeId)
      ? { state: { kind: "succeeded", output: ctx.outputs.get(outputNodeId) }, context: ctx }
      : crashed(outputNodeId, `output-missing: outputNodeId '${outputNodeId}' resolved but not found in ctx.outputs`, ctx);
  }
  const fallbackNodeId = lastProducingNode(ctx);
  return fallbackNodeId === undefined
    ? crashed(EXECUTOR_NODE_ID, "output-missing: outputNodeId unset and no active node produced output", ctx)
    : { state: { kind: "succeeded", output: ctx.outputs.get(fallbackNodeId) }, context: ctx };
};
