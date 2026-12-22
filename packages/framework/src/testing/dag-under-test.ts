// What the test kits share: a DAG with its nodes swapped for watched ones, and
// the checkpointer a map needs, over memory.

import type { Checkpointer } from "../checkpoint/checkpointer.js";
import { RedisCheckpointer, type RedisCheckpointerDriver } from "../checkpoint/redis-checkpointer.js";
import { recordFromNodeArray, validateDagShape } from "../shared/validate-dag.js";
import type { DagDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import { type Result } from "../types/result.js";

export type DagNode = DagDef["nodes"][number];
export type MapNode = Extract<DagNode, { kind: "map" }>;
export type LeafNode = Exclude<DagNode, MapNode>;

/** The same DAG over other nodes, validated again. */
export const withNodes = (dag: DagDef, nodes: readonly DagNode[]): Result<DagDef, FrameworkError> =>
  validateDagShape({ ...dag, nodes: recordFromNodeArray(nodes) }, dag.provenance);

/** The same DAG with every node, those of mapped children included, replaced. */
export const replaceNodes = (dag: DagDef, replace: (node: DagNode, dagId: string) => DagNode): Result<DagDef, FrameworkError> => {
  const nodes: DagNode[] = [];
  for (const node of dag.nodes) {
    if (node.kind !== "map") {
      nodes.push(replace(node, dag.id));
      continue;
    }
    const child = replaceNodes(node.mapping.child, replace);
    if (!child.ok) return child;
    nodes.push(replace({ ...node, mapping: { ...node.mapping, child: child.value } }, dag.id));
  }
  return withNodes(dag, nodes);
};

/** Enough of Redis for the real checkpointer; nothing expires within a run. */
const inMemoryRedis = (): RedisCheckpointerDriver => {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const saveNode: RedisCheckpointerDriver["eval"] = async (_script, _numKeys, nodesKey, _metaKey, nodeKey, payload) => {
    hashes.set(nodesKey, (hashes.get(nodesKey) ?? new Map()).set(nodeKey, payload));
  };
  return {
    get: async (key) => strings.get(key) ?? null,
    set: async (key, value) => strings.set(key, value),
    hgetall: async (key) => Object.fromEntries(hashes.get(key) ?? []),
    script: async () => "save-node",
    evalsha: saveNode,
    eval: saveNode,
  };
};

/** The real Redis checkpointer, which keeps map items as production does. */
export const inMemoryCheckpointer = (): Checkpointer => new RedisCheckpointer(inMemoryRedis());
