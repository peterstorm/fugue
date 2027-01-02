// The behaviour manifest (ADR-0116): what a checkpoint assumes about the DAG
// that wrote it, as plain data. Pure: building, parsing and comparing do no I/O.

import { z } from "zod";
import { isEnumWidening, schemaShapeHash, schemaWidenable, type WidenableSchema } from "../llm/schema-identity.js";
import { computePromptHash } from "../prompts/hash.js";
import { stableHash } from "../shared/hash.js";
import type { BehaviourChange } from "../types/behaviour-change.js";
import type { DagDef, EdgeDef, MapNodeDef, Predicate } from "../types/dag.js";
import type { NodeId } from "../types/ids.js";
import type { FieldCoverage, LlmBehaviour } from "../types/llm-behaviour.js";
import type { LlmDeclaration, NodeDef, NodeHumanReviewConfig, PromptAccess } from "../types/node.js";
import { PersistedNodeIdSchema } from "../types/persisted-id.js";
import { type Result, ok, err } from "../types/result.js";
import { edgeKey } from "./fingerprint.js";

/**
 * Bump when the same DAG would produce a different manifest (a new hash input,
 * or a Zod upgrade that changes a schema definition). A checkpoint stamped with
 * another version is checked by topology only, as one without a manifest is.
 * `resumeContractHash` has no such fallback: a change that moves it refuses the
 * runs stamped with the old value, whether or not this is bumped.
 */
export const BEHAVIOUR_MANIFEST_VERSION = 2;

const llmSchema = z.object({
  model: z.string(),
  prompt: z.string().nullable(),
  thinking: z.string(),
  outputContract: z.string(),
  tools: z.string(),
  toolChoice: z.string(),
  maxIterations: z.string(),
}) satisfies z.ZodType<LlmBehaviour>;

const widenableSchema: z.ZodType<WidenableSchema> = z.lazy(() => z.discriminatedUnion("t", [
  z.object({ t: z.literal("leaf"), v: z.string() }).readonly(),
  z.object({ t: z.literal("enum"), v: z.array(z.string()).readonly() }).readonly(),
  z.object({
    t: z.literal("part"),
    kind: z.enum(["list", "schema", "record"]),
    fields: z.array(z.object({
      key: z.string(),
      unordered: z.boolean(),
      values: z.array(widenableSchema),
    }).readonly()).readonly(),
  }).readonly(),
]));

const leafSchema = z.object({
  id: PersistedNodeIdSchema,
  kind: z.string(),
  input: z.string(),
  output: z.string(),
  gate: z.boolean(),
  /** Hash of the reviewer's prompt; `null` without a gate. */
  gatePrompt: z.string().nullable(),
  /** Kind, plus the resource of a read or write: freshness witnesses are stored under it. */
  sideEffect: z.string(),
  /** What answers an external call: `resource:<name>`, `declared` when `llm` describes it, or `none`. */
  externalResource: z.string(),
  confidence: z.string(),
  /** `null` when the node declares no LLM behaviour, so nothing is known about it. */
  llm: llmSchema.readonly().nullable(),
  /** Trees that prove an enum-only schema widening; absent in manifests written before #238. */
  widenable: z.object({ input: widenableSchema.nullable(), output: widenableSchema.nullable() }).readonly().optional(),
});

const edgeSchema = z.object({
  /** The node a change to this edge is reported at. */
  to: PersistedNodeIdSchema,
  /** `edgeKey`, plus the predicate's confidence floor: the edge's whole identity. */
  key: z.string(),
}).readonly();

const topologyOf = <N extends z.ZodType>(node: N) => ({
  /** Sorted by id. A list, because Zod drops the legal node id `__proto__` from a record. */
  nodes: z.array(node.readonly()).readonly(),
  /** Sorted by key. */
  edges: z.array(edgeSchema).readonly(),
  outputNode: PersistedNodeIdSchema.nullable(),
});

const nodeSchema = leafSchema.extend({
  /** A mapped child's nodes are leaves: nested maps are refused at validation. */
  map: z.object({
    ...topologyOf(leafSchema),
    childOutput: z.string(),
    widthFrom: z.string(),
    maxWidth: z.number(),
  }).readonly().nullable(),
}).refine(({ kind, map }) => (kind === "map") === (map !== null), "a map node, and only a map node, has a map");

const evalJudgeSchema = z.object({
  id: PersistedNodeIdSchema,
  config: z.string(),
}).readonly();

const manifestSchema = z.object({
  version: z.literal(BEHAVIOUR_MANIFEST_VERSION),
  ...topologyOf(nodeSchema),
  // Absent in manifests written before judges were tracked; they compare as no judges.
  evalJudges: z.array(evalJudgeSchema).readonly().default([]),
}).readonly();

/** A node as a validated DAG holds it, with its generics erased. */
type AnyNode = DagDef["nodes"][number];

type LeafManifest = Readonly<z.infer<typeof leafSchema>>;
type NodeManifest = Readonly<z.infer<typeof nodeSchema>>;
type MapManifest = NonNullable<NodeManifest["map"]>;
type EdgeManifest = z.infer<typeof edgeSchema>;
export type BehaviourManifest = z.infer<typeof manifestSchema>;

/**
 * What a changed field means for a run stored before the change: `refuse` when
 * stored outputs or gates may no longer hold, `record` when they still do but
 * later nodes will answer differently. A schema that `SettledNodes` covers is
 * recorded instead of refused.
 */
type ResumeEffect = "refuse" | "record";

/**
 * An effect for every field of `T` but `Omitted`. A nullable field can only
 * record: `null` compares as not known, yet it would still move the contract hash.
 */
type FieldEffects<T, Omitted extends keyof T> = {
  readonly [K in Exclude<keyof T, Omitted>]: null extends T[K] ? "record" : ResumeEffect;
};

/** The scalar fields; every LLM field records (`LLM_FIELD_EFFECTS`), so none reaches the contract hash. */
export const NODE_FIELD_EFFECTS = {
  kind: "refuse",
  input: "refuse",
  output: "refuse",
  gate: "refuse",
  gatePrompt: "record",
  sideEffect: "refuse",
  externalResource: "record",
  confidence: "refuse",
} as const satisfies FieldEffects<LeafManifest, "id" | "llm" | "widenable">;

/** The map's own fields; its child's topology refuses and its child's nodes follow `NODE_FIELD_EFFECTS`. */
export const MAP_FIELD_EFFECTS = {
  childOutput: "refuse",
  widthFrom: "refuse",
  maxWidth: "record",
} as const satisfies FieldEffects<MapManifest, "nodes" | "edges" | "outputNode">;

/** Every authored node field is tracked or excluded with a reason; a new one fails to compile here. */
export const NODE_FIELD_COVERAGE = {
  id: { tracked: "id" },
  kind: { tracked: "kind" },
  inputSchema: { tracked: "input" },
  outputSchema: { tracked: "output" },
  humanReview: { tracked: "gate" },
  sideEffects: { tracked: "sideEffect" },
  confidence: { tracked: "confidence" },
  llmBehaviour: { tracked: "llm" },
  mapping: { tracked: "map" },
  isSource: { excluded: "a source is a node without incoming edges, which the edges show" },
  requires: { excluded: "checked against the live context at every run start" },
  retry: { excluded: "pacing only" },
  run: { excluded: "code has no stable identity" },
} as const satisfies Record<keyof NodeDef | keyof MapNodeDef, FieldCoverage<keyof NodeManifest>>;

/** The same guarantee for the mapping descriptor of a map node. */
export const MAPPING_FIELD_COVERAGE = {
  child: { tracked: "nodes" },
  childOutputSchema: { tracked: "childOutput" },
  widthFrom: { tracked: "widthFrom" },
  maxWidth: { tracked: "maxWidth" },
  scheduling: { excluded: "pacing only: retuning a fan keeps its saved children (FR-051)" },
  authoredGather: { excluded: "the gathered field is part of the output schema" },
  reduce: { excluded: "code has no stable identity" },
} as const satisfies Record<keyof MapNodeDef["mapping"], FieldCoverage<keyof MapManifest>>;

/** The same guarantee for a gate. */
export const REVIEW_FIELD_COVERAGE = {
  prompt: { tracked: "gatePrompt" },
  decideWithinMs: { excluded: "pacing only: a waiting review keeps the deadline it was given (ADR-0144)" },
  show: { excluded: "presentation only: the reviewer's text is made once and stored with the review (ADR-0148)" },
  readOnlyFields: { excluded: "edit policy only: enforced when a reviewer edits the output" },
} as const satisfies Record<keyof NodeHumanReviewConfig, FieldCoverage<keyof LeafManifest>>;

type KeysOfEach<T> = T extends unknown ? keyof T : never;

/** The same guarantee for an edge and its predicate. */
export const EDGE_FIELD_COVERAGE = {
  from: { tracked: "edges" },
  to: { tracked: "edges" },
  kind: { tracked: "edges" },
  when: { tracked: "edges" },
  label: { tracked: "edges" },
  version: { tracked: "edges" },
  minConfidence: { tracked: "edges" },
  check: { excluded: "code has no stable identity; `version` stands for it" },
} as const satisfies Record<KeysOfEach<EdgeDef> | keyof Predicate<unknown>, FieldCoverage<keyof BehaviourManifest>>;

/** The same guarantee for the DAG itself. */
export const DAG_FIELD_COVERAGE = {
  id: { excluded: "the DAG fingerprint covers it" },
  nodes: { tracked: "nodes" },
  edges: { tracked: "edges" },
  outputNodeId: { tracked: "outputNode" },
  evalJudges: { tracked: "evalJudges" },
  retryLimits: { excluded: "pacing only" },
  defaultRetryLimit: { excluded: "pacing only" },
  exhaustiveRouters: { excluded: "routing metadata: the edges and enum schema already prove the cases" },
  provenance: { excluded: "authoring metadata" },
} as const satisfies Record<Extract<keyof DagDef, string>, FieldCoverage<keyof BehaviourManifest>>;

/** A registry that throws leaves the prompt unknown; the node reports the failure when it reads its prompt. */
const promptHashOf = (declared: LlmDeclaration, prompts: PromptAccess | null): string | null => {
  try {
    return declared.promptHash(prompts);
    // unread-failure: the node reports it when it reads its prompt
  } catch {
    return null;
  }
};

const llmBehaviourOf = (node: AnyNode, prompts: PromptAccess | null): LlmBehaviour | null =>
  node.kind === "map" || node.llmBehaviour === undefined
    ? null
    : { ...node.llmBehaviour.settings(), prompt: promptHashOf(node.llmBehaviour, prompts) };

/** Reads `llm` first: what a node declares about its call says more than the resource name. */
const externalResourceOf = ({ sideEffects }: AnyNode, llm: LlmBehaviour | null): string => {
  if (llm !== null) return "declared";
  return sideEffects.kind === "external-call" ? `resource:${sideEffects.resource}` : "none";
};

const leafOf = (node: AnyNode, prompts: PromptAccess | null): LeafManifest => {
  const { sideEffects } = node;
  const llm = llmBehaviourOf(node, prompts);
  return {
    id: node.id,
    kind: node.kind,
    input: schemaShapeHash(node.inputSchema),
    output: schemaShapeHash(node.outputSchema),
    gate: node.humanReview !== undefined,
    gatePrompt: node.humanReview === undefined ? null : computePromptHash(node.humanReview.prompt),
    sideEffect: sideEffects.kind === "reads" || sideEffects.kind === "writes"
      ? `${sideEffects.kind}:${sideEffects.resource}`
      : sideEffects.kind,
    externalResource: externalResourceOf(node, llm),
    confidence: node.confidence.mode,
    llm,
    widenable: { input: schemaWidenable(node.inputSchema), output: schemaWidenable(node.outputSchema) },
  };
};

const topologyFrom = <N>(dag: DagDef, nodeOf: (node: AnyNode) => N) => ({
  nodes: [...dag.nodes].sort((a, b) => (a.id < b.id ? -1 : 1)).map(nodeOf),
  edges: dag.edges
    .map((edge): EdgeManifest => ({
      to: edge.to,
      key: edge.kind === "conditional" && edge.when.minConfidence !== undefined
        ? `${edgeKey(edge)}:min:${edge.when.minConfidence}`
        : edgeKey(edge),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : 1)),
  outputNode: dag.outputNodeId ?? null,
});

/**
 * Derive a DAG's manifest. `prompts` resolves registry prompts; without it a
 * registry-backed prompt is `null`, which compares as "not known".
 */
export const behaviourManifest = (dag: DagDef, prompts: PromptAccess | null): BehaviourManifest => ({
  version: BEHAVIOUR_MANIFEST_VERSION,
  ...topologyFrom(dag, (node): NodeManifest => ({
    ...leafOf(node, prompts),
    map: node.kind !== "map" ? null : {
      ...topologyFrom(node.mapping.child, (child) => leafOf(child, prompts)),
      childOutput: schemaShapeHash(node.mapping.childOutputSchema),
      widthFrom: node.mapping.widthFrom,
      maxWidth: node.mapping.maxWidth,
    },
  })),
  evalJudges: (dag.evalJudges ?? []).map((judge) => ({
    id: judge.id,
    config: stableHash(judge.config),
  })),
});

/** What each node declares about its LLM call, a map's children as `map.child`. */
export const llmByNode = (manifest: BehaviourManifest): readonly (readonly [node: string, llm: LlmBehaviour | null])[] =>
  manifest.nodes.flatMap(({ id, llm, map }) => [
    [id, llm] as const,
    ...(map?.nodes ?? []).map((child) => [`${id}.${child.id}`, child.llm] as const),
  ]);

/** The LLM nodes, a map's children included, whose prompt could not be resolved. */
export const unresolvedPrompts = (manifest: BehaviourManifest): readonly string[] =>
  llmByNode(manifest).filter(([, llm]) => llm?.prompt === null).map(([node]) => node);

const keepKnownPrompt = <N extends LeafManifest>(stored: LeafManifest | undefined, live: N): N => {
  const known = stored?.llm?.prompt ?? null;
  return live.llm === null || live.llm.prompt !== null || known === null ? live : { ...live, llm: { ...live.llm, prompt: known } };
};

/**
 * The live manifest, with a prompt it could not resolve taken from the stored
 * one. Otherwise one failed registry read would erase what the run started
 * with, and the next prompt edit would go unrecorded.
 */
export const keepKnownPrompts = (stored: BehaviourManifest, live: BehaviourManifest): BehaviourManifest => ({
  ...live,
  nodes: live.nodes.map((node) => {
    const before = stored.nodes.find(({ id }) => id === node.id);
    const kept = keepKnownPrompt(before, node);
    if (kept.map === null) return kept;
    const children = before?.map?.nodes ?? [];
    return {
      ...kept,
      map: { ...kept.map, nodes: kept.map.nodes.map((child) => keepKnownPrompt(children.find(({ id }) => id === child.id), child)) },
    };
  }),
});

/** Parse a stored manifest; `undefined` when another manifest version wrote it. */
export const parseBehaviourManifest = (raw: unknown): Result<BehaviourManifest | undefined, string> => {
  const versioned = z.looseObject({ version: z.number() }).safeParse(raw);
  if (!versioned.success) return err("must be a behaviour manifest with a numeric version");
  if (versioned.data.version !== BEHAVIOUR_MANIFEST_VERSION) return ok(undefined);
  const parsed = manifestSchema.safeParse(raw);
  return parsed.success
    ? ok(parsed.data)
    : err(`is not a version ${BEHAVIOUR_MANIFEST_VERSION} behaviour manifest: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
};

export interface BehaviourDiff {
  readonly refused: readonly BehaviourChange[];
  readonly recorded: readonly BehaviourChange[];
}

type ClassifiedChange = Omit<BehaviourChange, "nodeId"> & { readonly effect: ResumeEffect };
type Fields = Readonly<Record<string, unknown>>;

const ABSENT = "absent";
const PRESENT = "present";

/**
 * Judge configuration changes are recorded, never refused: judges run after
 * the output and store nothing, so a parked run can continue without them.
 */
const diffEvalJudges = (
  stored: readonly z.infer<typeof evalJudgeSchema>[],
  live: readonly z.infer<typeof evalJudgeSchema>[],
): readonly LocatedChange[] => {
  const before = new Map(stored.map((judge) => [judge.id, judge]));
  const after = new Map(live.map((judge) => [judge.id, judge]));
  const changed = stored.flatMap((judge): readonly LocatedChange[] => {
    const now = after.get(judge.id);
    if (now === undefined) {
      return [{ nodeId: judge.id, field: "evalJudge", from: judge.config, to: ABSENT, effect: "record" }];
    }
    return now.config === judge.config
      ? []
      : [{ nodeId: judge.id, field: "evalJudge", from: judge.config, to: now.config, effect: "record" }];
  });
  const added = live.flatMap((judge): readonly LocatedChange[] =>
    before.has(judge.id)
      ? []
      : [{ nodeId: judge.id, field: "evalJudge", from: ABSENT, to: judge.config, effect: "record" }]);
  return [...changed, ...added];
};

/** Compare the listed fields; `null` on either side is "not known", never a change. */
const diffFields = <F extends Fields>(
  stored: F,
  live: F,
  effects: Readonly<Partial<Record<keyof F & string, ResumeEffect>>>,
  prefix = "",
): readonly ClassifiedChange[] =>
  (Object.entries(effects) as [keyof F & string, ResumeEffect][]).flatMap(([field, effect]) => {
    const from = stored[field];
    const to = live[field];
    if (from === null || to === null || from === to) return [];
    return [{ field: `${prefix}${field}`, from: String(from), to: String(to), effect }];
  });

const LLM_FIELD_EFFECTS = {
  model: "record",
  prompt: "record",
  thinking: "record",
  outputContract: "record",
  tools: "record",
  toolChoice: "record",
  maxIterations: "record",
} as const satisfies Record<keyof LlmBehaviour, "record">;

/** A schema change that is only enum widening is accepted like a settled schema change, and never outdates a stored output. */
const widenSchema = (stored: LeafManifest, live: LeafManifest, change: ClassifiedChange, prefix: string): ClassifiedChange => {
  if (prefix !== "" || (change.field !== "input" && change.field !== "output")) return change;
  const side = change.field;
  const widened = stored.widenable !== undefined && live.widenable !== undefined &&
    isEnumWidening(stored.widenable[side], live.widenable[side]);
  return widened ? { ...change, effect: "record", widening: "enum" } : change;
};

const diffLeaf = (stored: LeafManifest, live: LeafManifest, prefix = ""): readonly ClassifiedChange[] => [
  ...diffFields(stored, live, NODE_FIELD_EFFECTS, prefix).map((change) => widenSchema(stored, live, change, prefix)),
  ...(stored.llm !== null && live.llm !== null
    ? diffFields(stored.llm, live.llm, LLM_FIELD_EFFECTS, `${prefix}llm.`)
    : []),
];

type Topology<N> = Readonly<{ nodes: readonly N[]; edges: readonly EdgeManifest[]; outputNode: NodeId | null }>;

type LocatedChange = ClassifiedChange & Pick<BehaviourChange, "nodeId">;

/** The parts named on one side only, as absent/present changes. */
const diffPresence = <T>(
  stored: readonly T[],
  live: readonly T[],
  nameOf: (part: T) => string,
  locate: (part: T) => Pick<LocatedChange, "nodeId" | "field">,
): readonly LocatedChange[] => {
  const before = new Set(stored.map(nameOf));
  const after = new Set(live.map(nameOf));
  return [
    ...stored.filter((part) => !after.has(nameOf(part))).map((part) => ({ ...locate(part), from: PRESENT, to: ABSENT, effect: "refuse" as const })),
    ...live.filter((part) => !before.has(nameOf(part))).map((part) => ({ ...locate(part), from: ABSENT, to: PRESENT, effect: "refuse" as const })),
  ];
};

const diffOutputNode = (stored: NodeId | null, live: NodeId | null): readonly LocatedChange[] => {
  const at = live ?? stored;
  return at === null || stored === live
    ? []
    : [{ nodeId: at, field: "outputNode", from: stored ?? ABSENT, to: live ?? ABSENT, effect: "refuse" }];
};

const diffTopology = <N extends { readonly id: NodeId }>(
  stored: Topology<N>,
  live: Topology<N>,
  diffNode: (stored: N, live: N) => readonly ClassifiedChange[],
): readonly LocatedChange[] => [
  ...diffPresence(stored.nodes, live.nodes, ({ id }) => id, ({ id }) => ({ nodeId: id, field: "node" })),
  ...diffPresence(stored.edges, live.edges, ({ key }) => key, ({ to, key }) => ({ nodeId: to, field: `edge ${key}` })),
  ...diffOutputNode(stored.outputNode, live.outputNode),
  ...stored.nodes.flatMap((before) => {
    const after = live.nodes.find(({ id }) => id === before.id);
    return after === undefined ? [] : diffNode(before, after).map((change) => ({ nodeId: before.id, ...change }));
  }),
];

const diffMap = (stored: MapManifest, live: MapManifest): readonly ClassifiedChange[] => [
  ...diffFields(stored, live, MAP_FIELD_EFFECTS, "map."),
  ...diffTopology(stored, live, diffLeaf)
    .map(({ nodeId, field, ...change }) => ({ ...change, field: `map.${nodeId}.${field}` })),
];

/**
 * The nodes that a stored run is past (ADR-0143). A node is `over` when its wave
 * is: it ran, or its branch was not taken. It is `read` when the waves of all
 * its readers are over too, which is never so for a node that nothing reads or
 * that holds the run's result. Only a reroute runs either again.
 */
export type SettledNodes = ReadonlyMap<NodeId, "over" | "read">;

/** For a run of which it is not known how far it came. */
export const NOTHING_SETTLED: SettledNodes = new Map();

/** Only a node's own schemas: a map's saved children can still be read when a reroute runs it again. */
const settle = (change: LocatedChange, settled: SettledNodes): LocatedChange => {
  const past = settled.get(change.nodeId);
  const isPast = (change.field === "input" && past !== undefined) || (change.field === "output" && past === "read");
  return isPast ? { ...change, effect: "record" } : change;
};

/** Compare what a checkpoint was written under with what is about to run. */
export const diffBehaviour = (
  stored: BehaviourManifest,
  live: BehaviourManifest,
  settled: SettledNodes = NOTHING_SETTLED,
): BehaviourDiff => {
  const changes = [
    ...diffTopology(stored, live, (before, after) => [
      ...diffLeaf(before, after),
      // A map that became an ordinary node, or the reverse, already changed `kind`.
      ...(before.map !== null && after.map !== null ? diffMap(before.map, after.map) : []),
    ]),
    ...diffEvalJudges(stored.evalJudges ?? [], live.evalJudges ?? []),
  ].map((change) => settle(change, settled));
  const withEffect = (wanted: ResumeEffect): readonly BehaviourChange[] =>
    changes
      .filter(({ effect }) => effect === wanted)
      .map(({ nodeId, field, from, to, widening }) => ({
        nodeId, field, from, to,
        ...(widening === undefined ? {} : { widening }),
      }));
  return { refused: withEffect("refuse"), recorded: withEffect("record") };
};

const refusable = <F extends Fields>(
  fields: F,
  effects: Readonly<Partial<Record<keyof F & string, ResumeEffect>>>,
): Fields => Object.fromEntries(
  Object.entries(effects).filter(([, effect]) => effect === "refuse").map(([field]) => [field, fields[field]]));

const refusableTopology = <N extends { readonly id: string }>(topology: Topology<N>, ofNode: (node: N) => Fields): Fields => ({
  nodes: topology.nodes.map((node) => ({ id: node.id, ...ofNode(node) })),
  edges: topology.edges.map(({ key }) => key),
  outputNode: topology.outputNode,
});

/** Hash of exactly the fields whose change refuses a resume of a run in which nothing is settled. */
export const manifestContractHash = (manifest: BehaviourManifest): string =>
  stableHash(refusableTopology(manifest, (node) => ({
    ...refusable(node, NODE_FIELD_EFFECTS),
    map: node.map === null ? null : {
      ...refusable(node.map, MAP_FIELD_EFFECTS),
      ...refusableTopology(node.map, (child) => refusable(child, NODE_FIELD_EFFECTS)),
    },
  })));

/**
 * The string to stamp as `RunMeta.dagFingerprint` and pass as
 * `expectedDagFingerprint` when a caller drives a `Checkpointer` itself: it
 * changes when a resume would be refused, where `dagFingerprint` sees topology
 * only. It is compared as one string, so there is no version fallback: moving
 * from `dagFingerprint` to this, or a new way of deriving it, refuses runs
 * stamped with the old value. Let those finish first.
 */
export const resumeContractHash = (dag: DagDef): string =>
  stableHash({ dagId: dag.id, contract: manifestContractHash(behaviourManifest(dag, null)) });
