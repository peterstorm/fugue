import { z } from "zod";
import type { DagDef, MapNodeDef } from "../types/dag.js";
import { DAG_INPUT, type NodeId } from "../types/ids.js";
import { arrayElementOf, hasOwnChecks, objectFieldsOf, schemaFit, sometimes, type SchemaFit } from "./schema-fit.js";

/** One place where a value crosses from one schema to another. */
export interface EdgeSchemaCheck {
  /** The consumer, or the map node for a boundary inside a map. */
  readonly nodeId: NodeId;
  /** The producing node ids; more than one only when a fan-in schema cannot be split by key. */
  readonly sources: readonly NodeId[];
  /** The boundary in words, for messages. */
  readonly boundary: string;
  readonly fit: SchemaFit;
}

export type EdgeSchemaMismatch = EdgeSchemaCheck & { readonly fit: Extract<SchemaFit, { kind: "incompatible" }> };

export const isEdgeSchemaMismatch = (check: EdgeSchemaCheck): check is EdgeSchemaMismatch =>
  check.fit.kind === "incompatible";

export const describeEdgeSchemaMismatch = ({ boundary, fit }: EdgeSchemaMismatch): string => {
  const at = fit.path.length === 0 ? "" : ` at '${fit.path.join(".")}'`;
  const extent = fit.rejects === "every"
    ? "no value the producer returns is accepted"
    : "the producer can return a value that is refused";
  return `${boundary}: schemas do not fit${at} — ${fit.reason} (${extent}).`;
};

type Node = DagDef["nodes"][number];

/** `undefined` when no schema describes the value, e.g. the request inside `defineDag`. */
type KnownSchema = z.ZodType | undefined;

const fitOf = (producer: KnownSchema, consumer: KnownSchema): SchemaFit =>
  producer === undefined || consumer === undefined ? { kind: "unknown" } : schemaFit(producer, consumer);

/** An authored collect gather's output schema only rewraps the object it parsed, so its shape is exact. */
const outputSchemaOf = (node: Node): z.ZodType => {
  if (node.kind !== "map" || node.mapping.authoredGather === undefined) return node.outputSchema;
  const fields = objectFieldsOf(node.outputSchema, "output");
  return fields === undefined ? node.outputSchema : z.object(Object.fromEntries(fields));
};

interface Source {
  readonly id: NodeId;
  readonly schema: KnownSchema;
}

/**
 * Mirrors `buildNodeInput`: one source delivers its bare output, two or more an
 * object keyed by source id with `undefined` for a branch that did not run.
 */
const checkNodeInput = (node: Node, sources: readonly Source[], optional: ReadonlySet<NodeId>): readonly EdgeSchemaCheck[] => {
  const check = (from: readonly Source[], fit: SchemaFit): EdgeSchemaCheck => ({
    nodeId: node.id,
    sources: from.map(({ id }) => id),
    boundary: `edge ${from.map(({ id }) => `'${id}'`).join(", ")} -> '${node.id}'`,
    fit,
  });
  if (sources.length === 0) return [];
  if (sources.length === 1) return [check(sources, fitOf(sources[0]!.schema, node.inputSchema))];

  const delivered = ({ id, schema }: Source): KnownSchema => (optional.has(id) ? schema?.optional() : schema);
  const fields = objectFieldsOf(node.inputSchema, "input");
  if (fields === undefined) {
    const keyed = z.object(Object.fromEntries(sources.map((source) => [source.id, delivered(source) ?? z.unknown()])));
    return [check(sources, schemaFit(keyed, node.inputSchema))];
  }
  const undecided = hasOwnChecks(node.inputSchema);
  // A source without a key is `fan-in-key-mismatch`, reported on its own.
  return sources.filter(({ id }) => fields.has(id)).map((source) => {
    const fit = fitOf(delivered(source), fields.get(source.id));
    return check([source], undecided && fit.kind === "compatible" ? { kind: "unknown" } : fit);
  });
};

/** The node whose output the child DAG returns, when topology alone decides it. */
const childOutputNode = (child: DagDef): Node | undefined => {
  if (child.outputNodeId !== undefined) return child.nodes.find(({ id }) => id === child.outputNodeId);
  const sinks = child.nodes.filter(({ id }) => child.edges.every((edge) => edge.from !== id));
  return sinks.length === 1 ? sinks[0] : undefined;
};

/**
 * Inside a map: each item enters the child, the child's output leaves it, and a
 * collect gathers it. A map over no items passes all three, so none of them can
 * refuse every value.
 */
const checkMap = (node: MapNodeDef): readonly EdgeSchemaCheck[] => {
  const { child, childOutputSchema, widthFrom, authoredGather } = node.mapping;
  const items = objectFieldsOf(node.inputSchema, "output")?.get(widthFrom);
  const output = childOutputNode(child);
  const collected = authoredGather === undefined
    ? undefined
    : objectFieldsOf(node.outputSchema, "output")?.get(authoredGather.field);
  const inMap = (sources: readonly NodeId[], boundary: string, fit: SchemaFit): EdgeSchemaCheck =>
    ({ nodeId: node.id, sources, boundary: `map '${node.id}' ${boundary}`, fit: sometimes(fit) });
  return [
    ...checkEdgeSchemas(child, items === undefined ? undefined : arrayElementOf(items))
      .map(({ sources, boundary, fit }) => inMap(sources, `child ${boundary}`, fit)),
    inMap(output === undefined ? [] : [output.id], "child output -> childOutputSchema",
      fitOf(output === undefined ? undefined : outputSchemaOf(output), childOutputSchema)),
    ...(authoredGather === undefined ? [] : [
      inMap([node.id], "childOutputSchema -> collectedItemSchema",
        fitOf(childOutputSchema, collected === undefined ? undefined : arrayElementOf(collected))),
    ]),
  ];
};

/**
 * Whether each value the DAG passes along an edge, or across a map's item and
 * gather boundaries, is accepted where it arrives. `requestSchema` describes
 * what `DAG_INPUT` delivers; without it those edges are `unknown`.
 */
export const checkEdgeSchemas = (
  dag: Pick<DagDef, "nodes" | "edges" | "outputNodeId">,
  requestSchema?: z.ZodType,
): readonly EdgeSchemaCheck[] => {
  const outputs = new Map<NodeId, KnownSchema>([
    [DAG_INPUT, requestSchema],
    ...dag.nodes.map((node) => [node.id, outputSchemaOf(node)] as const),
  ]);
  return dag.nodes.flatMap((node) => {
    const incoming = dag.edges.filter((edge) => edge.to === node.id);
    const optional = new Set(incoming.filter((edge) => edge.kind !== "unconditional").map((edge) => edge.from));
    return [
      ...checkNodeInput(node, incoming.map(({ from }) => ({ id: from, schema: outputs.get(from) })), optional),
      ...(node.kind === "map" ? checkMap(node) : []),
    ];
  });
};
