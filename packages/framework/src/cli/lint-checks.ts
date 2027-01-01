// Structural lint checks that run after `defineDag` accepted a DAG, catching
// what the topology validator cannot see (Zod schema contents) or does not
// own (advisories). Pure functions over a `DagDef`.
//
//   B1 (error)    fan-in-key-mismatch — a fan-in node's object-schema keys must
//                 equal the set of incoming node ids.
//   B4 (error)    edge-schema-mismatch — a consumer refuses a value its
//                 producer can return.
//   B2 (advisory) redundant-passthrough — a transform that only forwards the
//                 DAG request; wire the consumer with a `DAG_INPUT` edge.
//   B3 (advisory) shape-helper-hint — a manual `defineDag` isomorphic to a
//                 shape helper; never fires on a helper-built DAG.

import type { DagDef } from "../types/dag.js";
import type { EdgeSchemaCounts, LintAdvisory, LintError } from "./types.js";
import type { z } from "zod";
import { computeIncomingByNode } from "../shared/topology.js";
import { topoSort } from "../shared/topo.js";
import { formatFrameworkError } from "../types/errors.js";
import { fanInKeyCheck, describeFanInKeyMismatch } from "../executor/fan-in-keys.js";
import { isDagInput } from "../types/ids.js";
import {
  checkEdgeSchemas,
  describeEdgeSchemaMismatch,
  isEdgeSchemaMismatch,
  type EdgeSchemaCheck,
} from "../shared/edge-schemas.js";

interface DagAnalysis {
  readonly errors: readonly LintError[];
  readonly advisories: readonly LintAdvisory[];
  readonly edgeSchemas: EdgeSchemaCounts;
}

// ---------------------------------------------------------------------------
// B1 — fan-in key check
// ---------------------------------------------------------------------------

const checkFanInKeys = (dag: DagDef): LintError[] => {
  const incomingByNode = computeIncomingByNode(dag);
  const errors: LintError[] = [];

  for (const node of dag.nodes) {
    const incoming = incomingByNode.get(node.id);
    if (incoming === undefined) continue;

    // The runtime builds a keyed object only for ≥2 sources (buildNodeInput).
    const sources = [...incoming.required, ...incoming.optional];
    if (sources.length < 2) continue;

    const check = fanInKeyCheck(node.inputSchema, sources);
    if (check.kind !== "mismatch") continue; // ok or unverifiable → skip

    errors.push({
      kind: "fan-in-key-mismatch",
      nodeId: node.id,
      message: describeFanInKeyMismatch(node.id, sources, check),
      missingKeys: check.missing,
      extraKeys: check.extra,
    });
  }
  for (const node of dag.nodes) {
    if (node.kind === "map") errors.push(...checkFanInKeys(node.mapping.child));
  }
  return errors;
};

// ---------------------------------------------------------------------------
// B4 — edge schemas
// ---------------------------------------------------------------------------

const edgeSchemaErrors = (checks: readonly EdgeSchemaCheck[]): LintError[] =>
  checks.filter(isEdgeSchemaMismatch).map((check) => ({
    kind: "edge-schema-mismatch",
    nodeId: check.nodeId,
    message: describeEdgeSchemaMismatch(check),
    sources: check.sources,
    sourcesInside: check.sourcesInside,
    path: check.fit.path,
    rejects: check.fit.rejects,
  }));

const countEdgeSchemas = (checks: readonly EdgeSchemaCheck[]): EdgeSchemaCounts => ({
  compatible: checks.filter(({ fit }) => fit.kind === "compatible").length,
  unknown: checks.filter(({ fit }) => fit.kind === "unknown").length,
});

// ---------------------------------------------------------------------------
// B3 — shape-helper hint (advisory)
// ---------------------------------------------------------------------------

const edgeKey = (from: string, to: string): string => `${from}\0${to}`;

/**
 * Adjacency list in node order — the one stored fact; counts, degrees,
 * sources, sinks and the edge set are derived from it.
 */
type ShapeGraph = ReadonlyMap<string, readonly string[]>;

const buildShapeGraph = (dag: DagDef, edges: readonly DagDef["edges"][number][]): ShapeGraph => {
  const outTargets = new Map<string, string[]>(dag.nodes.map((n) => [n.id as string, []]));
  for (const e of edges) outTargets.get(e.from as string)!.push(e.to as string);
  return outTargets;
};

const targetsOf = (g: ShapeGraph, id: string): readonly string[] => g.get(id) ?? [];

const edgeCountOf = (g: ShapeGraph): number =>
  [...g.values()].reduce((count, targets) => count + targets.length, 0);

const inDegreesOf = (g: ShapeGraph): ReadonlyMap<string, number> => {
  const indeg = new Map<string, number>([...g.keys()].map((id) => [id, 0]));
  for (const targets of g.values()) {
    for (const t of targets) indeg.set(t, (indeg.get(t) ?? 0) + 1);
  }
  return indeg;
};

const sourcesOf = (g: ShapeGraph): readonly string[] => {
  const indeg = inDegreesOf(g);
  return [...g.keys()].filter((id) => indeg.get(id) === 0);
};

const sinksOf = (g: ShapeGraph): readonly string[] =>
  [...g.keys()].filter((id) => targetsOf(g, id).length === 0);

const edgeSetOf = (g: ShapeGraph): ReadonlySet<string> =>
  new Set([...g].flatMap(([from, targets]) => targets.map((to) => edgeKey(from, to))));

// Linear: single chain — one source, one sink, every node in/out degree ≤ 1.
const linearChainHint = (dag: DagDef, g: ShapeGraph): LintAdvisory | null => {
  const indeg = inDegreesOf(g);
  const isChain =
    edgeCountOf(g) === g.size - 1 &&
    sourcesOf(g).length === 1 &&
    sinksOf(g).length === 1 &&
    [...g.keys()].every((id) => (indeg.get(id) ?? 0) <= 1 && targetsOf(g, id).length <= 1);
  if (!isChain) return null;
  return {
    kind: "shape-helper-hint",
    helper: "defineLinearDag",
    message:
      `DAG '${dag.id as string}' is a linear chain — consider ` +
      `defineLinearDag([...]) so the edges are inferred from node order.`,
  };
};

// Fan-out with a single join (diamond): source→each branch, each branch→join,
// and nothing else. Reconstruct the helper's edge set and compare exactly.
const diamondHint = (
  dag: DagDef,
  g: ShapeGraph,
  source: string,
  branches: readonly string[],
): LintAdvisory | null => {
  const firstBranchTargets = targetsOf(g, branches[0]!);
  if (firstBranchTargets.length !== 1) return null;
  const join = firstBranchTargets[0]!;
  if (join === source || branches.includes(join)) return null;
  const expected = new Set<string>();
  for (const b of branches) {
    expected.add(edgeKey(source, b));
    expected.add(edgeKey(b, join));
  }
  const actualEdges = edgeSetOf(g);
  if (expected.size !== actualEdges.size || ![...expected].every((k) => actualEdges.has(k))) {
    return null;
  }
  return {
    kind: "shape-helper-hint",
    helper: "defineDiamond",
    message:
      `DAG '${dag.id as string}' is one source fanning out to ` +
      `${branches.length} branches that reconverge on '${join}' — ` +
      `consider defineDiamond({ source, branches, join }).`,
  };
};

// Fan-out with no join: every edge leaves the source; branches are all sinks.
const fanOutHint = (dag: DagDef, g: ShapeGraph, branches: readonly string[]): LintAdvisory | null => {
  if (edgeCountOf(g) !== branches.length || !branches.every((b) => targetsOf(g, b).length === 0)) {
    return null;
  }
  return {
    kind: "shape-helper-hint",
    helper: "defineFanOut",
    message:
      `DAG '${dag.id as string}' is one source fanning out to ` +
      `${branches.length} parallel branches — consider ` +
      `defineFanOut({ source, branches }).`,
  };
};

/**
 * Suggest a shape helper when a manual `defineDag` is edge-for-edge
 * isomorphic to one. Conditional/default edges (router territory) never match.
 */
const detectShapeHelper = (dag: DagDef): LintAdvisory | null => {
  if (dag.provenance !== undefined) return null; // already used a helper
  if (dag.nodes.length < 2) return null;
  // `DAG_INPUT` edges are request wiring, not node topology.
  const edges = dag.edges.filter((e) => !isDagInput(e.from));
  if (!edges.every((e) => e.kind === "unconditional")) return null;

  const graph = buildShapeGraph(dag, edges);

  const linear = linearChainHint(dag, graph);
  if (linear !== null) return linear;

  const sources = sourcesOf(graph);
  if (sources.length !== 1) return null;
  const source = sources[0]!;
  const branches = targetsOf(graph, source);
  if (branches.length < 2) return null;

  return diamondHint(dag, graph, source, branches) ?? fanOutHint(dag, graph, branches);
};

// ---------------------------------------------------------------------------
// B2 — redundant-passthrough detector (advisory)
// ---------------------------------------------------------------------------

/**
 * Flag the request-carrier idiom: a transform whose sole source is
 * `DAG_INPUT` and whose input and output schemas are the same reference.
 * Schema identity is the static proxy for "forwards its input unchanged";
 * the sole-`DAG_INPUT` condition spares ordinary A→A transforms.
 */
const detectRedundantPassthrough = (dag: DagDef): LintAdvisory[] => {
  const incomingByNode = computeIncomingByNode(dag);
  const advisories: LintAdvisory[] = [];
  for (const node of dag.nodes) {
    if (node.kind !== "transform") continue;
    if (node.inputSchema !== node.outputSchema) continue;
    const incoming = incomingByNode.get(node.id);
    if (incoming === undefined) continue;
    const sources = [...incoming.required, ...incoming.optional];
    if (sources.length !== 1 || !isDagInput(sources[0]!)) continue;
    advisories.push({
      kind: "redundant-passthrough",
      nodeId: node.id,
      message:
        `Transform '${node.id as string}' only forwards the DAG request one hop (its sole input is DAG_INPUT ` +
        `and its input/output schemas are identical). Delete it and wire its consumer directly with a ` +
        `{ from: DAG_INPUT, to: <consumer> } edge.`,
    });
  }
  return advisories;
};

/** Errors fail `runLint`; advisories ride alongside. `requestSchema` describes what `DAG_INPUT` delivers. */
export const analyzeDag = (dag: DagDef, requestSchema?: z.ZodType): DagAnalysis => {
  const sorted = topoSort(dag);
  const cycleErrors: readonly LintError[] = sorted.ok
    ? []
    : [{
        kind: "dag-definition-error",
        dagId: dag.id,
        message: `[defineDag] DAG '${dag.id}' is unsound: ${formatFrameworkError(sorted.error)}`,
        detail: sorted.error,
      }];
  const shapeHint = detectShapeHelper(dag);
  const edgeChecks = checkEdgeSchemas(dag, requestSchema);
  return {
    errors: [...cycleErrors, ...checkFanInKeys(dag), ...edgeSchemaErrors(edgeChecks)],
    edgeSchemas: countEdgeSchemas(edgeChecks),
    advisories: [
      ...(shapeHint === null ? [] : [shapeHint]),
      ...detectRedundantPassthrough(dag),
    ],
  };
};
