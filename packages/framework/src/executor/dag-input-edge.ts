// The request flows only over `DAG_INPUT` edges (C0 / 0.2.0), so each
// single-entry shape helper wires it to its entry node.

import { DAG_INPUT, type DagInputId, type NodeId } from "../types/ids.js";
import type { DagDef } from "../types/dag.js";

/** The `$input` edge to a shape helper's entry node; empty for a source node (it consumes no input). */
export const dagInputEdgeFor = (
  node: DagDef["nodes"][number],
): readonly { readonly from: DagInputId; readonly to: NodeId }[] =>
  node.isSource === true ? [] : [{ from: DAG_INPUT, to: node.id }];
