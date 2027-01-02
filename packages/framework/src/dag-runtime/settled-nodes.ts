// How far a stored run has come, as far as a changed DAG is concerned
// (ADR-0143). Pure: the resume and `fugue diff` both read it from a checkpoint.

import { match, P } from "ts-pattern";
import type { SettledNodes } from "../checkpoint/behaviour-manifest.js";
import type { BehaviourChange } from "../types/behaviour-change.js";
import type { NodeId } from "../types/ids.js";
import type { DagMachineContextPersisted, DagPhase, OutdatedOutputs } from "./types.js";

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

/** Whole waves only: a node that finished in a wave that failed or parked is not over. */
export const settledNodesOf = (
  state: DagPhase,
  context: Pick<DagMachineContextPersisted, "waves" | "edges" | "outputNodeId">,
): SettledNodes => {
  const over = new Set(context.waves.slice(0, firstOpenWave(state)).flat());
  const isRead = (nodeId: NodeId): boolean => {
    const readers = context.edges.filter(({ from }) => from === nodeId);
    return nodeId !== context.outputNodeId && readers.length > 0 && readers.every(({ to }) => over.has(to));
  };
  return new Map([...over].map((nodeId) => [nodeId, isRead(nodeId) ? "read" : "over"]));
};

/**
 * The outdated outputs once a resume has accepted `changes`. A branch that was
 * not taken stored no output, so there is none to be outdated. A change to a
 * node's input or output schema makes its stored output outdated until it runs
 * again; a schema that is back at the one its output was written under, as
 * after a rollback, is current.
 */
export const outdatedOutputsAfter = (
  known: OutdatedOutputs,
  changes: readonly BehaviourChange[],
  outputs: DagMachineContextPersisted["outputs"],
): OutdatedOutputs =>
  changes
    .filter(({ field, nodeId, widening }) => widening === undefined && (field === "output" || field === "input") && outputs.has(nodeId))
    .reduce<OutdatedOutputs>((outdated, { nodeId, from, to }) => {
      const writtenUnder = outdated.get(nodeId) ?? from;
      const others = [...outdated].filter(([other]) => other !== nodeId);
      return new Map(writtenUnder === to ? others : [...others, [nodeId, writtenUnder]]);
    }, known);
