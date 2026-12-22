import { z } from "zod";
import type { DagDef, MapNodeDef } from "../types/dag.js";
import { DAG_INPUT, type NodeId } from "../types/ids.js";
import { arrayElementOf, hasOwnChecks, objectFieldsOf, schemaFit, sometimes, type SchemaFit } from "./schema-fit.js";
import { possibleActiveSets, seedInitialActiveSet } from "./topology.js";

/** One place where a value crosses from one schema to another. */
export interface EdgeSchemaCheck {
  /** The consumer, or the (outermost) map node for a boundary inside a map. */
  readonly nodeId: NodeId;
  /** The producing node ids; more than one only when a fan-in schema cannot be split by key. */
  readonly sources: readonly NodeId[];
  /** The map nodes, outermost first, whose child DAG holds `sources`; empty when they sit beside `nodeId`. */
  readonly sourcesInside: readonly NodeId[];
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

/** Whether a source has run whenever its consumer runs; `undecided` when the DAG has too many routes to list. */
type Presence = "always" | "sometimes" | "undecided";

/**
 * What decides it is whether the source ran, not whether its edge was chosen:
 * `buildNodeInput` reads the output of a router whose edge to the node was not taken.
 */
const presenceIn = (dag: DagDef): ((source: NodeId, consumer: NodeId) => Presence) => {
  const always = seedInitialActiveSet(dag);
  if (dag.nodes.every(({ id }) => always.has(id))) return () => "always";
  const activeSets = possibleActiveSets(dag);
  return (source, consumer) => {
    if (source === DAG_INPUT || always.has(source)) return "always";
    if (activeSets === undefined) return "undecided";
    return activeSets.some((active) => active.has(consumer) && !active.has(source)) ? "sometimes" : "always";
  };
};

interface Source {
  readonly id: NodeId;
  readonly schema: KnownSchema;
  readonly presence: Presence;
}

/** A skipped node's `undefined` never went through its schema, so it is an option of its own, tried first. */
const orAbsent = (schema: KnownSchema): KnownSchema => (schema === undefined ? undefined : z.undefined().or(schema));

/** The fit of what `sources` deliver, given the fit for a choice of schema per source. */
const fitDelivered = (sources: readonly Source[], fit: (schemaOf: (source: Source) => KnownSchema) => SchemaFit): SchemaFit => {
  const withAbsent = fit(({ schema, presence }) => (presence === "always" ? schema : orAbsent(schema)));
  if (withAbsent.kind !== "incompatible" || sources.every(({ presence }) => presence !== "undecided")) return withAbsent;
  // Only a mismatch that does not rest on the undecided absence is proven.
  const present = fit(({ schema, presence }) => (presence === "sometimes" ? orAbsent(schema) : schema));
  return present.kind === "incompatible" ? sometimes(present) : { kind: "unknown" };
};

/**
 * Mirrors `buildNodeInput`: one source delivers its bare output, two or more an
 * object keyed by source id with `undefined` for a source that did not run.
 */
const checkNodeInput = (node: Node, sources: readonly Source[]): readonly EdgeSchemaCheck[] => {
  const check = (from: readonly Source[], fit: SchemaFit): EdgeSchemaCheck => ({
    nodeId: node.id,
    sources: from.map(({ id }) => id),
    sourcesInside: [],
    boundary: `edge ${from.map(({ id }) => `'${id}'`).join(", ")} -> '${node.id}'`,
    fit,
  });
  if (sources.length === 0) return [];
  if (sources.length === 1) return [check(sources, fitOf(sources[0]!.schema, node.inputSchema))];

  const fields = objectFieldsOf(node.inputSchema, "input");
  if (fields === undefined) {
    return [check(sources, fitDelivered(sources, (schemaOf) =>
      schemaFit(z.object(Object.fromEntries(sources.map((source) => [source.id, schemaOf(source) ?? z.unknown()]))), node.inputSchema)))];
  }
  const undecided = hasOwnChecks(node.inputSchema);
  // A source without a key is `fan-in-key-mismatch`, reported on its own.
  return sources.filter(({ id }) => fields.has(id)).map((source) => {
    const fit = fitDelivered([source], (schemaOf) => fitOf(schemaOf(source), fields.get(source.id)));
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
  const inMap = (from: Pick<EdgeSchemaCheck, "sources" | "sourcesInside">, boundary: string, fit: SchemaFit): EdgeSchemaCheck =>
    ({ ...from, nodeId: node.id, boundary: `map '${node.id}' ${boundary}`, fit: sometimes(fit) });
  return [
    ...checkEdgeSchemas(child, items === undefined ? undefined : arrayElementOf(items))
      .map(({ sources, sourcesInside, boundary, fit }) =>
        inMap({ sources, sourcesInside: [node.id, ...sourcesInside] }, `child ${boundary}`, fit)),
    inMap({ sources: output === undefined ? [] : [output.id], sourcesInside: [node.id] }, "child output -> childOutputSchema",
      fitOf(output === undefined ? undefined : outputSchemaOf(output), childOutputSchema)),
    ...(authoredGather === undefined ? [] : [
      inMap({ sources: [node.id], sourcesInside: [] }, "childOutputSchema -> collectedItemSchema",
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
  dag: DagDef,
  requestSchema?: z.ZodType,
): readonly EdgeSchemaCheck[] => {
  const outputs = new Map<NodeId, KnownSchema>([
    [DAG_INPUT, requestSchema],
    ...dag.nodes.map((node) => [node.id, outputSchemaOf(node)] as const),
  ]);
  const presence = presenceIn(dag);
  return dag.nodes.flatMap((node) => {
    const incoming = dag.edges.filter((edge) => edge.to === node.id);
    return [
      ...checkNodeInput(node, incoming.map(({ from }) => ({ id: from, schema: outputs.get(from), presence: presence(from, node.id) }))),
      ...(node.kind === "map" ? checkMap(node) : []),
    ];
  });
};
