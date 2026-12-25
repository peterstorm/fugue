// defineFanOut — convenience for the "one source, N parallel siblings,
// optional convergence" shape:
//
//          ┌─→ branch[0]
//   source ┤   ...           (→ join, if provided)
//          └─→ branch[N-1]
//
// `outputNodeId` is the join when present, otherwise the last branch. Sugar
// over `defineDagFromArray`.

import type { DagDef, DagProvenance } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { defineDagFromArray } from "./define-dag.js";
import { dagInputEdgeFor } from "./dag-input-edge.js";

/** Fan-out branches; the tuple makes an empty list a compile error. */
export type NonEmptyNodeList = readonly [
  DagDef["nodes"][number],
  ...DagDef["nodes"][number][],
];

export interface FanOutDagConfig {
  readonly id: string;
  readonly source: DagDef["nodes"][number];
  readonly branches: NonEmptyNodeList;
  readonly join?: DagDef["nodes"][number];
  readonly evalJudges?: readonly EvalJudgeNodeDef[] | undefined;
  readonly defaultRetryLimit?: number | undefined;
  readonly retryLimits?: Readonly<Record<string, number>> | undefined;
}

/**
 * Define a fan-out DAG: one source, N parallel branches, optionally
 * converging on a join node.
 *
 * ```ts
 * // Parallel fetches, no convergence — last branch is the output
 * const dag = defineFanOut({
 *   id: "parallel-fetch",
 *   source: triggerNode,
 *   branches: [fetchCrm, fetchBilling, fetchSupport],
 * });
 *
 * // Parallel fetches, converging on merge
 * const dag = defineFanOut({
 *   id: "enrich-customer",
 *   source: triggerNode,
 *   branches: [fetchCrm, fetchBilling, fetchSupport],
 *   join: mergeNode,
 * });
 * ```
 *
 * When `join` is present, it receives a fan-in input keyed by each branch's
 * id: `{ "fetch-crm": ..., "fetch-billing": ..., "fetch-support": ... }`.
 * Design `join.inputSchema` accordingly.
 */
export const defineFanOut = (
  config: FanOutDagConfig,
  // Internal: defineDiamond delegates here but stamps its own provenance.
  provenance: DagProvenance = "fan-out",
): DagDef => {
  const sourceId = config.source.id as string;
  const joinNode = config.join;

  const sourceEdges = config.branches.map((branch) => ({
    from: sourceId,
    to: branch.id as string,
  }));

  const joinEdges = joinNode
    ? config.branches.map((branch) => ({
        from: branch.id as string,
        to: joinNode.id as string,
      }))
    : [];

  const nodes = joinNode
    ? [config.source, ...config.branches, joinNode]
    : [config.source, ...config.branches];

  const outputNodeId = joinNode
    ? (joinNode.id as string)
    : (config.branches[config.branches.length - 1]!.id as string);

  return defineDagFromArray({
    id: config.id,
    nodes,
    edges: [...dagInputEdgeFor(config.source), ...sourceEdges, ...joinEdges],
    outputNodeId,
    evalJudges: config.evalJudges,
    defaultRetryLimit: config.defaultRetryLimit,
    retryLimits: config.retryLimits,
    provenance,
  });
};
