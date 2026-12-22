// Topology helpers — pure static graph analysis (adjacency, reachability, incoming sources).

import type { DagDef, EdgeDef } from "../types/dag.js";
import {
  isConditionalEdge,
  isDefaultEdge,
  isUnconditionalEdge,
} from "../types/dag.js";
import type { NodeId } from "../types/ids.js";
import { isDagInput } from "../types/ids.js";
import type { IncomingSources } from "../shared/incoming.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

export type { IncomingSources };

/**
 * Seed the initial active set: every node reachable from a wave-0 entry point
 * along unconditional edges only. Conditional and default targets are added
 * later when their predicate fires.
 *
 * Wave-0 entry points are nodes with no incoming edges from real nodes;
 * virtual `DAG_INPUT` edges are already satisfied and do not count.
 */
export function seedInitialActiveSet(dag: DagDef): ReadonlySet<NodeId> {
  const edges = dag.edges;
  const outgoing = computeOutgoingByNode(dag);
  const nodeIds = dag.nodes.map(n => n.id);

  const incomingCount = new Map<NodeId, number>();
  for (const id of nodeIds) incomingCount.set(id, 0);
  for (const e of edges) {
    if (isDagInput(e.from)) continue;
    incomingCount.set(e.to, (incomingCount.get(e.to) ?? 0) + 1);
  }

  const seeds = nodeIds.filter((id) => (incomingCount.get(id) ?? 0) === 0);

  const active = new Set<NodeId>(seeds);
  const stack = [...seeds];
  while (stack.length > 0) {
    for (const e of outgoing.get(stack.pop()!) ?? []) {
      if (!isUnconditionalEdge(e) || active.has(e.to)) continue;
      active.add(e.to);
      stack.push(e.to);
    }
  }
  return active;
}

/**
 * Expand `prev` to include `chosenTargets` and every node forward-reachable
 * from them along unconditional edges (closure-free `unconditionalAdj`). Idempotent.
 */
export const expandActive = (
  unconditionalAdj: ReadonlyMap<NodeId, readonly NodeId[]>,
  prev: ReadonlySet<NodeId>,
  chosenTargets: Iterable<NodeId>,
): ReadonlySet<NodeId> => {
  const next = new Set(prev);
  const stack: NodeId[] = [];
  for (const t of chosenTargets) {
    if (!next.has(t)) {
      next.add(t);
      stack.push(t);
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const to of (unconditionalAdj.get(cur) ?? [])) {
      if (!next.has(to)) {
        next.add(to);
        stack.push(to);
      }
    }
  }
  return next;
};

/** The question each gated node asks its reviewer. */
export const reviewPromptsOf = (dag: DagDef): ReadonlyMap<NodeId, NonEmptyString> =>
  new Map(dag.nodes.flatMap((n) => (n.humanReview === undefined ? [] : [[n.id, n.humanReview.prompt] as const])));

/** Out-edges bucketed by `from`; sink nodes and the `$input` source are absent (consumers guard with `?? []`). */
export const computeOutgoingByNode = (
  dag: DagDef,
): ReadonlyMap<NodeId, readonly EdgeDef[]> => {
  const map = new Map<NodeId, EdgeDef[]>();
  for (const e of dag.edges) {
    if (isDagInput(e.from)) continue;
    const bucket = map.get(e.from);
    if (bucket) bucket.push(e);
    else map.set(e.from, [e]);
  }
  return map;
};

/** Closure-free, serializable targets of unconditional out-edges by `from`, for `expandActive`. */
export const computeUnconditionalAdj = (
  dag: DagDef,
): ReadonlyMap<NodeId, readonly NodeId[]> => {
  const map = new Map<NodeId, NodeId[]>();
  for (const e of dag.edges) {
    if (!isUnconditionalEdge(e)) continue;
    if (isDagInput(e.from)) continue;
    const bucket = map.get(e.from);
    if (bucket) bucket.push(e.to);
    else map.set(e.from, [e.to]);
  }
  return map;
};

/**
 * Per-node input wiring derived from edges. `required`: the upstream always
 * runs and its unconditional edge always fires (`$input` included). `optional`:
 * conditional/default edges, and unconditional edges from a source that is not
 * always-active. Input shape depends on total source count, not bucket.
 */
const incomingSourcesFor = (
  dag: DagDef,
  toNodeId: NodeId,
  alwaysActive: ReadonlySet<NodeId>,
): IncomingSources => {
  const required = new Set<NodeId>();
  const optional = new Set<NodeId>();
  for (const e of dag.edges) {
    if (e.to !== toNodeId) continue;
    const isRequired = !isConditionalEdge(e) && !isDefaultEdge(e) && (isDagInput(e.from) || alwaysActive.has(e.from));
    (isRequired ? required : optional).add(e.from);
  }
  return { required: [...required], optional: [...optional] };
};

/** `IncomingSources` for every node, keyed by node id. */
export const computeIncomingByNode = (
  dag: DagDef,
): ReadonlyMap<NodeId, IncomingSources> => {
  const alwaysActive = seedInitialActiveSet(dag);
  const out = new Map<NodeId, IncomingSources>();
  for (const n of dag.nodes) {
    out.set(n.id, incomingSourcesFor(dag, n.id, alwaysActive));
  }
  return out;
};
