// How far a stored run has come, as far as a changed DAG is concerned
// (ADR-0143). Pure: the resume and `fugue diff` both read it from a checkpoint.

import { match, P } from "ts-pattern";
import type { SettledNodes } from "../checkpoint/behaviour-manifest.js";
import type { NodeId } from "../types/ids.js";
import type { DagMachineContextPersisted, DagPhase } from "./types.js";
import { waveIndexByNodeId } from "./wave-resolution.js";

/**
 * The first wave that may still run a node. The wave of a gate is over: its
 * nodes ran, and only the decision is missing. A failure does not say how far
 * its run came.
 */
const firstOpenWave = (state: DagPhase): number =>
  match(state)
    .with({ kind: P.union("pending", "failed") }, () => 0)
    .with({ kind: P.union("running", "retrying", "parked") }, ({ wave }) => wave)
    .with({ kind: P.union("awaiting-human", "suspended", "retrying-hook") }, ({ wave }) => wave + 1)
    .with({ kind: "succeeded" }, () => Number.POSITIVE_INFINITY)
    .exhaustive();

/**
 * Whole waves only: a node that finished in a wave that failed or parked still
 * counts as open. A node that nothing reads may hold the run's result, so its
 * output never counts as read.
 */
export const settledNodesOf = (
  state: DagPhase,
  context: Pick<DagMachineContextPersisted, "waves" | "edges" | "outputNodeId">,
): SettledNodes => {
  const open = firstOpenWave(state);
  const ran = new Set<NodeId>([...waveIndexByNodeId(context)].filter(([, wave]) => wave < open).map(([nodeId]) => nodeId));
  const isRead = (nodeId: NodeId): boolean => {
    const readers = context.edges.filter(({ from }) => from === nodeId);
    return nodeId !== context.outputNodeId && readers.length > 0 && readers.every(({ to }) => ran.has(to));
  };
  return { ran, read: new Set([...ran].filter(isRead)) };
};
