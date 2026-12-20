// Shared describe assembly: the stable LLM-facing DAG contract used by both
// `fugue describe` (CLI) and `GET /dags/:id/manifest` (host), kept in one place
// so the two surfaces cannot drift.

import { match } from "ts-pattern";
import type { z } from "zod";
import type { DagDef, DagNodeDef } from "../types/dag.js";
import type { FrameworkError } from "../types/errors.js";
import type { FanEstimator } from "../types/fan-scheduling.js";
import { type Result, ok, err } from "../types/result.js";
import { topoSort } from "../shared/topo.js";
import { inventoryCapabilities, runtimeNodeInventory } from "../shared/runtime-node-inventory.js";
import { zodToJsonSchema } from "../llm/zod-schema.js";

/**
 * Per-node describe payload. Stable JSON contract — adding a field is a minor
 * version bump for LLM authoring consumers.
 */
interface DescribedNodeBase {
  readonly id: string;
  readonly sideEffects: string;
  readonly requires: readonly string[];
  readonly humanReview: boolean;
}

/**
 * Map-node describe payload. The child DAG is not separately registered, so its
 * nodes and edges are projected here; the top-level `waves` stay outer-only.
 */
export interface DescribedMap {
  readonly widthFrom: string;
  readonly maxWidth: number;
  /** Authored, defaulted fan scheduling before any host cap (F1 PR-D, AD-8). */
  readonly scheduling: Readonly<{ readonly childConcurrency: number; readonly estimator: FanEstimator }>;
  readonly childDagId: string;
  readonly gather: Readonly<{ readonly kind: "collect"; readonly field: string }> | null;
  readonly childNodes: readonly DescribedNode[];
  readonly childEdges: readonly DescribedEdge[];
}

export type DescribedNode =
  | (DescribedNodeBase & {
      readonly kind: "map";
      readonly mapping: DescribedMap;
    })
  | (DescribedNodeBase & {
      readonly kind: Exclude<DagNodeDef["kind"], "map">;
      readonly mapping?: never;
    });

export type DescribedEdge =
  | { readonly from: string; readonly to: string; readonly kind: "unconditional" }
  | {
      readonly from: string;
      readonly to: string;
      readonly kind: "conditional";
      readonly predicateLabel: string;
      readonly predicateVersion: number;
    }
  | { readonly from: string; readonly to: string; readonly kind: "default" };

/**
 * Stable describe payload; the host wraps it with team metadata. Absent fields
 * are `null`, never omitted, so LLM tooling need not branch on presence.
 */
export interface DescribedDag {
  readonly id: string;
  readonly route: string;
  readonly description: string;
  readonly version: string;
  readonly inputSchema: Record<string, unknown> | null;
  readonly outputSchema: Record<string, unknown> | null;
  readonly outputNodeId: string | null;
  readonly nodes: readonly DescribedNode[];
  readonly edges: readonly DescribedEdge[];
  readonly waves: readonly (readonly string[])[];
  readonly prompts: readonly string[];
  readonly capabilities: readonly string[];
}

/** Sink for non-fatal schema-serialization failures (the payload carries `null`). */
export interface DescribeWarningSink {
  readonly onSchemaSerializationError: (
    where:
      | { readonly field: "inputSchema" }
      | { readonly field: "outputSchema"; readonly nodeId: string },
    err: unknown,
  ) => void;
}

export interface BuildDescribedDagInput {
  readonly dag: DagDef;
  readonly inputSchema?: unknown;
  readonly route: string;
  readonly description: string;
  readonly version: string;
  /** Prompts the host loaded; unioned with node-introspected names. The CLI omits it. */
  readonly loadedPrompts?: ReadonlyMap<string, string>;
  /** Required so a degraded (`null`) schema is never indistinguishable from an absent one. */
  readonly warningSink: DescribeWarningSink;
}

const isZodSchema = (value: unknown): value is z.ZodType<unknown> =>
  value !== null &&
  typeof value === "object" &&
  typeof (value as { parse?: unknown }).parse === "function";

const safeZodToJsonSchema = (
  schema: unknown,
  onError: (e: unknown) => void,
): Record<string, unknown> | null => {
  if (schema === undefined) return null;
  try {
    if (!isZodSchema(schema)) {
      throw new TypeError("expected a Zod schema");
    }
    return zodToJsonSchema(schema);
  } catch (e) {
    // A broken sink must not break describe's best-effort Result boundary.
    try {
      onError(e);
    } catch {
      // No secondary channel; the null schema remains authoritative.
    }
    return null;
  }
};

const describeNode = (
  node: DagDef["nodes"][number],
): DescribedNode => {
  const base: DescribedNodeBase = {
    id: node.id,
    sideEffects: node.sideEffects.kind,
    requires: [...(node.requires as readonly string[])],
    humanReview: node.humanReview !== undefined,
  };
  if (node.kind !== "map") return { ...base, kind: node.kind };
  return {
    ...base,
    kind: "map",
    mapping: {
      widthFrom: node.mapping.widthFrom,
      maxWidth: node.mapping.maxWidth,
      // Already plain data: the validator froze a fresh `parseFanScheduling` result here (FR-001, FR-046).
      scheduling: node.mapping.scheduling,
      childDagId: node.mapping.child.id,
      gather: node.mapping.authoredGather === undefined
        ? null
        : Object.freeze({
            kind: node.mapping.authoredGather.kind,
            field: node.mapping.authoredGather.field,
          }),
      // Nested maps are rejected at validation; the recursion is defensive.
      childNodes: node.mapping.child.nodes.map(describeNode),
      childEdges: node.mapping.child.edges.map(describeEdge),
    },
  };
};

const describeEdge = (e: DagDef["edges"][number]): DescribedEdge =>
  match(e)
    .with({ kind: "unconditional" }, (edge) => ({
      from: edge.from,
      to: edge.to,
      kind: "unconditional" as const,
    }))
    .with({ kind: "conditional" }, (edge) => ({
      from: edge.from,
      to: edge.to,
      kind: "conditional" as const,
      predicateLabel: edge.when.label,
      predicateVersion: edge.when.version,
    }))
    .with({ kind: "default" }, (edge) => ({
      from: edge.from,
      to: edge.to,
      kind: "default" as const,
    }))
    .exhaustive();

/** The `promptName` the LLM node factories surface, if any. */
const readNodePromptName = (
  node: DagDef["nodes"][number],
): string | null => {
  if (node.kind !== "llm") return null;
  const candidate = (node as { readonly promptName?: unknown }).promptName;
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : null;
};

const collectPromptNames = (
  nodes: DagDef["nodes"],
  loadedPrompts: ReadonlyMap<string, string> | undefined,
): string[] => {
  const set = new Set<string>();
  // Union host-loaded prompts with node references so omissions on either side stay visible.
  if (loadedPrompts) {
    for (const name of loadedPrompts.keys()) set.add(name);
  }
  for (const node of nodes) {
    const name = readNodePromptName(node);
    if (name !== null) set.add(name);
  }
  return [...set].sort();
};

const outputSchemaOf = (
  node: DagDef["nodes"][number],
  warningSink: DescribeWarningSink,
): Record<string, unknown> | null =>
  safeZodToJsonSchema(node.outputSchema, (e) => {
    warningSink.onSchemaSerializationError(
      { field: "outputSchema", nodeId: node.id },
      e,
    );
  });

/**
 * Build a `DescribedDag` from a branded `DagDef`. Returns `Err` for invariant
 * violations validation should already exclude: an unsortable topology and an
 * `outputNodeId` naming an unknown node. Unrenderable schemas go to
 * `warningSink` and become `null`.
 */
export const buildDescribedDag = (
  input: BuildDescribedDagInput,
): Result<DescribedDag, FrameworkError> => {
  const { dag, warningSink } = input;
  const waves = topoSort(dag);
  if (!waves.ok) return err(waves.error);
  const outputNode =
    dag.outputNodeId === undefined
      ? null
      : dag.nodes.find((n) => n.id === dag.outputNodeId) ?? null;
  if (outputNode === null && dag.outputNodeId !== undefined) {
    return err({
      kind: "validation" as const,
      nodeId: dag.outputNodeId,
      message: `outputNodeId references unknown node '${dag.outputNodeId}'`,
    });
  }
  const runtimeNodes = runtimeNodeInventory(dag).nodes;

  return ok({
    id: dag.id,
    route: input.route,
    description: input.description,
    version: input.version,
    inputSchema: safeZodToJsonSchema(input.inputSchema, (e) => {
      warningSink.onSchemaSerializationError({ field: "inputSchema" }, e);
    }),
    outputSchema:
      outputNode === null ? null : outputSchemaOf(outputNode, warningSink),
    outputNodeId:
      dag.outputNodeId !== undefined ? dag.outputNodeId : null,
    nodes: dag.nodes.map(describeNode),
    edges: dag.edges.map(describeEdge),
    waves: waves.value,
    prompts: collectPromptNames(runtimeNodes, input.loadedPrompts),
    capabilities: inventoryCapabilities(dag),
  });
};
