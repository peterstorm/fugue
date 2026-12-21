// defineSources — the multi-root constructor (C1). The most common real
// topology: N parallel sources fanning into a keyed join.
//
//   source[0] ─┐
//   source[1] ─┤
//   ...        ├─→ join ─(→ assemble)
//   source[N] ─┘
//
// The join's `inputSchema` keys must equal the source ids (checked at module
// load). The request reaches `join`/`assemble` only if that node declares a
// `"$input"` key, which wires a `DAG_INPUT` edge into that fan-in slot.

import type { DagDef } from "../types/dag.js";
import type { EvalJudgeNodeDef } from "../nodes/eval-judge.js";
import { DagDefinitionError, defineDagFromArray } from "./define-dag.js";
import { nodeId, DAG_INPUT } from "../types/ids.js";
import { objectSchemaKeys, objectSchemaRequiredKeys } from "../llm/zod-schema.js";
import { fanInKeyCheck, describeFanInKeyMismatch } from "./fan-in-keys.js";
import type { NonEmptyNodeList } from "./define-fan-out.js";

export interface SourcesDagConfig {
  readonly id: string;
  /** Parallel root source nodes (built with `createSourceNode`). */
  readonly sources: NonEmptyNodeList;
  /** Fan-in node keyed by the source node ids. */
  readonly join: DagDef["nodes"][number];
  /** Optional second-stage fan-in over the join; the output node when present. */
  readonly assemble?: DagDef["nodes"][number];
  readonly evalJudges?: readonly EvalJudgeNodeDef[];
  readonly defaultRetryLimit?: number;
  readonly retryLimits?: Readonly<Record<string, number>>;
}

/** Whether an object `inputSchema` declares a `"$input"` slot (non-object schemas: no). */
const declaresInputKey = (schema: unknown): boolean =>
  objectSchemaKeys(schema)?.includes(DAG_INPUT as string) ?? false;

/**
 * Reject an optional `"$input"` key: the request is always delivered, so the
 * optional form has no meaning. An unintrospectable schema is left to runtime.
 */
const assertInputKeyRequired = (
  dagId: string,
  fanInId: string,
  schema: unknown,
): void => {
  const required = objectSchemaRequiredKeys(schema);
  if (required === null) return;
  if (required.includes(DAG_INPUT as string)) return;
  throw new DagDefinitionError(dagId, {
    kind: "validation",
    nodeId: nodeId(fanInId),
    message:
      `Fan-in node '${fanInId}' declares "$input" as an optional key — the DAG request is ` +
      `always delivered, so "$input" must be a required property. Drop the .optional()/.nullish() ` +
      `on the "$input" field of its inputSchema.`,
  });
};

/**
 * Reject a fan-in whose keys differ from its incoming ids. The runtime keys the
 * input only for ≥2 incoming sources, so single-source nodes are skipped.
 */
const assertFanInKeys = (
  dagId: string,
  fanInId: string,
  schema: unknown,
  incomingIds: readonly string[],
): void => {
  if (incomingIds.length < 2) return;
  const check = fanInKeyCheck(schema, incomingIds);
  if (check.kind !== "mismatch") return;
  throw new DagDefinitionError(dagId, {
    kind: "validation",
    nodeId: nodeId(fanInId),
    message: describeFanInKeyMismatch(fanInId, incomingIds, check),
  });
};

// Friendlier than the later `root-expects-input` for a non-source root.
const assertSourceNodes = (config: SourcesDagConfig): void => {
  if (config.sources.length === 0) {
    throw new DagDefinitionError(config.id, {
      kind: "validation",
      nodeId: nodeId(config.id),
      message: "defineSources requires at least one source",
    });
  }

  for (const s of config.sources) {
    if (s.isSource !== true) {
      throw new DagDefinitionError(config.id, {
        kind: "root-expects-input",
        nodeId: nodeId(s.id as string),
        message:
          `defineSources source '${s.id as string}' is not a source node — build it with ` +
          `createSourceNode so its fetch is (ctx) => …. A source consumes no DAG input`,
      });
    }
  }
};

/** Which fan-in nodes (join / assemble) receive the DAG request in a `"$input"` slot. */
interface RequestSlots {
  readonly join: boolean;
  readonly assemble: boolean;
}

const resolveRequestSlots = (config: SourcesDagConfig): RequestSlots => {
  const join = declaresInputKey(config.join.inputSchema);
  if (join) assertInputKeyRequired(config.id, config.join.id as string, config.join.inputSchema);
  const assembleNode = config.assemble;
  const assemble = assembleNode !== undefined && declaresInputKey(assembleNode.inputSchema);
  if (assembleNode && assemble) {
    assertInputKeyRequired(config.id, assembleNode.id as string, assembleNode.inputSchema);
  }
  return { join, assemble };
};

const requestEdgesFor = (
  config: SourcesDagConfig,
  slots: RequestSlots,
): { from: string; to: string }[] => {
  const edges: { from: string; to: string }[] = [];
  if (slots.join) edges.push({ from: DAG_INPUT as string, to: config.join.id as string });
  if (config.assemble && slots.assemble) {
    edges.push({ from: DAG_INPUT as string, to: config.assemble.id as string });
  }
  return edges;
};

const assertSourcesFanInKeys = (config: SourcesDagConfig, slots: RequestSlots): void => {
  const joinId = config.join.id as string;
  assertFanInKeys(config.id, joinId, config.join.inputSchema, [
    ...config.sources.map((s) => s.id as string),
    ...(slots.join ? [DAG_INPUT as string] : []),
  ]);
  if (config.assemble) {
    assertFanInKeys(config.id, config.assemble.id as string, config.assemble.inputSchema, [
      joinId,
      ...(slots.assemble ? [DAG_INPUT as string] : []),
    ]);
  }
};

/**
 * Define a multi-source DAG: N parallel source roots → keyed fan-in join →
 * optional assemble.
 *
 * ```ts
 * const dag = defineSources({
 *   id: "lead-scoring",
 *   sources: [fetchWeights, fetchBranches, fetchPastCustomers],
 *   join: scoreLeads,      // inputSchema keyed by the three source ids
 *   assemble: assembleLeads, // inputSchema: { "score-leads": …, "$input": Request }
 * });
 * ```
 *
 * `assemble` here consumes the request because its schema declares `"$input"`;
 * `defineSources` adds the `{ from: DAG_INPUT, to: "assemble-leads" }` edge.
 */
export const defineSources = (config: SourcesDagConfig): DagDef => {
  assertSourceNodes(config);

  const joinId = config.join.id as string;

  const sourceEdges = config.sources.map((s) => ({
    from: s.id as string,
    to: joinId,
  }));

  const assembleNode = config.assemble;
  const joinToAssemble = assembleNode
    ? [{ from: joinId, to: assembleNode.id as string }]
    : [];

  const slots = resolveRequestSlots(config);
  const requestEdges = requestEdgesFor(config, slots);
  assertSourcesFanInKeys(config, slots);

  const nodes = assembleNode
    ? [...config.sources, config.join, assembleNode]
    : [...config.sources, config.join];

  const outputNodeId = (assembleNode ?? config.join).id as string;

  return defineDagFromArray({
    id: config.id,
    nodes,
    edges: [...sourceEdges, ...joinToAssemble, ...requestEdges],
    outputNodeId,
    evalJudges: config.evalJudges,
    defaultRetryLimit: config.defaultRetryLimit,
    retryLimits: config.retryLimits,
    provenance: "sources",
  });
};
