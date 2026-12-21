// defineLinearDag — A → B → C → D, edges inferred from array order, the last
// node the output. Sugar over `defineDagFromArray`.

import type { DagDef } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { DagDefinitionError, defineDagFromArray } from "./define-dag.js";
import { nodeId } from "../types/ids.js";
import { dagInputEdgeFor } from "./dag-input-edge.js";

export interface LinearDagConfig {
  readonly id: string;
  readonly nodes: DagDef["nodes"];
  readonly evalJudges?: readonly EvalJudgeNodeDef[];
  readonly defaultRetryLimit?: number;
  readonly retryLimits?: Readonly<Record<string, number>>;
}

/**
 * Define a linear DAG where nodes execute sequentially in array order.
 *
 * ```ts
 * const dag = defineLinearDag({
 *   id: "my-pipeline",
 *   nodes: [fetchNode, transformNode, llmNode],
 * });
 * // Produces edges: fetch→transform→llm, output: llm
 * ```
 */
export const defineLinearDag = (config: LinearDagConfig): DagDef => {
  if (config.nodes.length === 0) {
    throw new DagDefinitionError(config.id, {
      kind: "validation",
      nodeId: nodeId(config.id),
      message: "defineLinearDag requires at least one node",
    });
  }

  // A repeated node forms a cycle (`[A, B, C, A]` → C→A) that passes edge
  // uniqueness and would only surface on the first request; refuse it here.
  const repeated = config.nodes.find(
    (node, i) => config.nodes.findIndex((other) => other.id === node.id) !== i,
  );
  if (repeated !== undefined) {
    throw new DagDefinitionError(config.id, {
      kind: "validation",
      nodeId: repeated.id,
      message:
        `defineLinearDag lists node '${repeated.id}' more than once; a linear ` +
        "chain is built from array order, so a repeat would form a cycle",
    });
  }

  const chainEdges = config.nodes.slice(0, -1).map((node, i) => ({
    from: node.id as string,
    to: config.nodes[i + 1]!.id as string,
  }));

  // The first node is the entry and gets the `$input` edge.
  const edges = [...dagInputEdgeFor(config.nodes[0]!), ...chainEdges];

  const lastNode = config.nodes[config.nodes.length - 1]!;

  return defineDagFromArray({
    id: config.id,
    nodes: config.nodes,
    edges,
    outputNodeId: lastNode.id as string,
    evalJudges: config.evalJudges,
    defaultRetryLimit: config.defaultRetryLimit,
    retryLimits: config.retryLimits,
    provenance: "linear",
  });
};
