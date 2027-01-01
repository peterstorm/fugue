// Topology helpers — pure static graph analysis (adjacency, reachability, incoming sources, possible routes).

import type { DagDef, EdgeDef } from "../types/dag.js";
import {
  isConditionalEdge,
  isDefaultEdge,
  isUnconditionalEdge,
} from "../types/dag.js";
import type { NodeId } from "../types/ids.js";
import { isDagInput } from "../types/ids.js";
import type { IncomingSources } from "./incoming.js";
import { topoSort, type TopologyInput } from "./topo.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

/**
 * Seed the initial active set: every node reachable from a wave-0 entry point
 * along unconditional edges only. Conditional and default targets are added
 * later when their predicate fires.
 *
 * Wave-0 entry points are nodes with no incoming edges from real nodes;
 * virtual `DAG_INPUT` edges are already satisfied and do not count.
 */
export function seedInitialActiveSet(dag: TopologyInput): ReadonlySet<NodeId> {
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
  dag: TopologyInput,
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
  dag: TopologyInput,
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

/** Routers in a row multiply the ways a run can go; past this many the answer is not worked out. */
const MAX_ACTIVE_SETS = 4096;

/**
 * Every set of nodes a run can end up activating, when each router may take any
 * of its branches: `decideRoute` picks exactly one guarded or default target.
 * `undefined` when there are too many to list.
 */
export const possibleActiveSets = (dag: TopologyInput): readonly ReadonlySet<NodeId>[] | undefined => {
  const waves = topoSort(dag);
  // unread-failure: a cyclic graph has no enumerated active sets and is rejected by validation
  if (!waves.ok) return undefined;
  const outgoing = computeOutgoingByNode(dag);
  const unconditionalAdj = computeUnconditionalAdj(dag);
  const keyOf = (active: ReadonlySet<NodeId>): string => dag.nodes.map(({ id }) => (active.has(id) ? "1" : "0")).join("");

  let sets: readonly ReadonlySet<NodeId>[] = [seedInitialActiveSet(dag)];
  // Upstream first, so whether a router itself runs is settled when it is reached.
  for (const router of waves.value.flat()) {
    const branches = (outgoing.get(router) ?? []).filter((e) => !isUnconditionalEdge(e));
    if (branches.length === 0) continue;
    const reached = sets.flatMap((active) =>
      active.has(router) ? branches.map(({ to }) => expandActive(unconditionalAdj, active, [to])) : [active]);
    sets = [...new Map(reached.map((active) => [keyOf(active), active])).values()];
    if (sets.length > MAX_ACTIVE_SETS) return undefined;
  }
  return sets;
};
