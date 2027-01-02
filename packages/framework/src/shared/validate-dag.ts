import type {
  DagDef,
  DagDefInput,
  EdgeDef,
  EdgeDefRawInput,
} from "../types/dag.js";
import type { NodesRecord, MapNodeDef } from "../types/dag.js";
import { MAP_FAN_RESOURCE, isAuthoredCollectGather, isConditionalEdge, isDefaultEdge, isUnconditionalEdge } from "../types/dag.js";
import { asMaxWidth, asWidthFrom } from "../types/map-width.js";
import { asReviewWindowMs } from "../types/review-window.js";
import { parseFanScheduling } from "../types/fan-scheduling.js";
import { safeErrorMessage } from "../types/safe-error.js";
import type { FrameworkError } from "../types/errors.js";
import type { EvalJudgeNodeDef } from "../types/eval-judge.js";
import { frameworkError } from "../types/error-factories.js";
import type { NodeId } from "../types/ids.js";
import { nodeId, tryNodeId, tryDagId, DAG_INPUT, isDagInput } from "../types/ids.js";
import { type Result, ok, err } from "../types/result.js";
import { declaresNoRepeat, isReason, repeatProblem } from "./repeat-declaration.js";
import { checkEdgeSchemas, describeEdgeSchemaMismatch, isEdgeSchemaMismatch } from "./edge-schemas.js";
import { topoSort } from "./topo.js";
import {
  computeOutgoingByNode,
  computeUnconditionalAdj,
  possibleActiveSets,
  seedInitialActiveSet,
} from "./topology.js";
import { CONFIDENCE_ORDER, type ConfidenceBucket } from "../types/confidence.js";
import { enumValuesOf } from "./zod-enum.js";

type NodeDefOf = DagDef["nodes"][number];

/** A structural check: the first violation, or `undefined` when the check passes. */
type Violation = FrameworkError | undefined;

const firstViolation = <T>(items: Iterable<T>, check: (item: T) => Violation): Violation => {
  for (const item of items) {
    const violation = check(item);
    if (violation !== undefined) return violation;
  }
  return undefined;
};

const validationErr = (nodeId: NodeId, message: string): FrameworkError => ({
  kind: "validation" as const,
  nodeId,
  message,
});

/** A validation error scoped to the DAG rather than one node. */
const dagErr = (message: string): FrameworkError => validationErr(nodeId("__dag__"), message);

/** Normalize a shape-checked raw edge with its already-parsed endpoint proofs. */
const normalizeEdge = (e: EdgeDefRawInput, from: NodeId, to: NodeId): EdgeDef => {
  if ("kind" in e && e.kind === "default") {
    return Object.freeze({ from, to, kind: "default" as const });
  }
  if ("when" in e) {
    return Object.freeze({ from, to, kind: "conditional" as const, when: e.when });
  }
  return Object.freeze({ from, to, kind: "unconditional" as const });
};

/** Own the validated routing policy instead of retaining caller-owned state. */
const snapshotEdge = (edge: EdgeDef): EdgeDef =>
  isConditionalEdge(edge)
    ? Object.freeze({ ...edge, when: Object.freeze({ ...edge.when }) })
    : edge;

/** Own retry overrides before any reconstruction can observe caller accessors. */
const mergeRetryLimits = (
  existing: Readonly<Record<string, number>> | undefined,
  overrides: Readonly<Record<string, number>>,
): Result<Readonly<Record<string, number>>, FrameworkError> => {
  try {
    return ok({ ...(existing ?? {}), ...overrides });
  } catch (cause) {
    return err(dagErr(`invalid retryLimits override capture: ${safeErrorMessage(cause)}`));
  }
};

/**
 * Capture every node-owned policy container once before validation. Schemas and
 * executable closures remain opaque references; the data around them becomes
 * plain parser-owned state so accessors cannot change between proof and issue.
 */
const captureNodeInput = (node: NodeDefOf): Result<NodeDefOf, FrameworkError> => {
  // A TS-bypassing node without a sideEffects container would spread to `{}` and
  // carry `sideEffects: undefined` into the DagDef. Maps are rejected separately
  // by snapshotMapping.
  if (node.kind !== "map" && (node as { readonly sideEffects?: unknown }).sideEffects === undefined) {
    return err(dagErr(
      `node '${safeErrorMessage(node.id)}' is missing sideEffects — every NodeDef carries a side-effect profile with a kind`,
    ));
  }
  try {
    const captured = { ...node };
    const retry = captured.retry === undefined
      ? undefined
      : {
          ...captured.retry,
          ...(captured.retry.backoffMs !== undefined
            ? { backoffMs: [...captured.retry.backoffMs] as [number, ...number[]] }
            : {}),
        };
    const common = {
      ...captured,
      requires: [...captured.requires],
      sideEffects: { ...captured.sideEffects },
      confidence: { ...captured.confidence },
      ...(captured.humanReview !== undefined ? { humanReview: { ...captured.humanReview } } : {}),
      ...(retry !== undefined ? { retry } : {}),
    };
    return ok((captured.kind === "map"
      ? { ...common, mapping: { ...captured.mapping } }
      : common) as NodeDefOf);
  } catch (cause) {
    return err(dagErr(`invalid node capture: ${safeErrorMessage(cause)}`));
  }
};

/** Capture the complete raw DAG envelope before any invariant reads. */
const captureExhaustiveRouters = (
  raw: unknown,
): Result<Readonly<Record<string, readonly string[]>> | undefined, FrameworkError> => {
  if (raw === undefined) return ok(undefined);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err(dagErr("exhaustiveRouters must be a record mapping node ids to enum values"));
  }
  const entries: [string, readonly string[]][] = [];
  for (const [key, values] of Object.entries(raw)) {
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
      return err(dagErr(`exhaustiveRouters['${key}'] must list string enum values`));
    }
    entries.push([key, Object.freeze([...values])]);
  }
  return ok(Object.freeze(Object.fromEntries(entries)));
};

const captureDagInput = (input: DagDefInput): Result<DagDefInput, FrameworkError> => {
  try {
    const captured = { ...input };
    const exhaustiveRouters = captureExhaustiveRouters(captured.exhaustiveRouters);
    if (!exhaustiveRouters.ok) return exhaustiveRouters;
    const nodeEntries: [string, NodeDefOf][] = [];
    for (const [key, node] of Object.entries(captured.nodes)) {
      const nodeCapture = captureNodeInput(node);
      if (!nodeCapture.ok) return nodeCapture;
      nodeEntries.push([key, nodeCapture.value]);
    }
    const edges = captured.edges.map((raw) => {
      const edge = { ...raw };
      if (!("when" in edge)) return edge;
      const predicate = edge.when;
      return typeof predicate === "object" && predicate !== null && !Array.isArray(predicate)
        ? { ...edge, when: { ...predicate } }
        : edge;
    }) as readonly EdgeDefRawInput[];
    return ok({
      ...captured,
      nodes: Object.fromEntries(nodeEntries),
      edges,
      ...(captured.retryLimits !== undefined ? { retryLimits: { ...captured.retryLimits } } : {}),
      ...(exhaustiveRouters.value !== undefined ? { exhaustiveRouters: exhaustiveRouters.value } : {}),
    });
  } catch (cause) {
    return err(dagErr(`invalid DAG capture: ${safeErrorMessage(cause)}`));
  }
};

/** Own evaluator data, retaining opaque executable references rather than freezing closures. */
const snapshotEvalJudges = (
  input: Pick<DagDefInput, "evalJudges">,
): Result<readonly EvalJudgeNodeDef[] | undefined, FrameworkError> => {
  try {
    const judges = input.evalJudges;
    if (judges === undefined) return ok(undefined);
    return ok(Object.freeze(judges.map((judge) => {
      // Capture each accessor once; all subsequent reads use these own data values.
      const captured = { ...judge };
      const config = { ...captured.config };
      return Object.freeze({
        ...captured,
        config: Object.freeze({
          ...config,
          criteria: Object.freeze([...config.criteria]),
          ...(config.rubric !== undefined ? { rubric: Object.freeze({ ...config.rubric }) } : {}),
        }),
      });
    })));
  } catch (cause) {
    return err(dagErr(`invalid evaluator snapshot: ${safeErrorMessage(cause)}`));
  }
};

const freezeRetry = (retry: NonNullable<NodeDefOf["retry"]>) =>
  Object.freeze({
    ...retry,
    ...(retry.backoffMs !== undefined
      ? { backoffMs: Object.freeze([...retry.backoffMs] as [number, ...number[]]) }
      : {}),
  });

/** Defensive immutable copy issued only after the node has passed validation. */
const snapshotNode = (node: NodeDefOf): Result<NodeDefOf, FrameworkError> => {
  try {
    const captured = { ...node };
    const mapped = captured.kind === "map" ? snapshotMapping(captured) : ok(undefined);
    if (!mapped.ok) return mapped;
    return ok(Object.freeze({
      ...captured,
      ...(mapped.value !== undefined ? { mapping: mapped.value } : {}),
      requires: captured.kind === "map"
        ? Object.freeze(["checkpointer"] as const)
        : Object.freeze([...captured.requires]),
      sideEffects: Object.freeze({ ...captured.sideEffects }),
      confidence: Object.freeze({ ...captured.confidence }),
      ...(captured.humanReview !== undefined ? { humanReview: Object.freeze({ ...captured.humanReview }) } : {}),
      ...(captured.retry !== undefined ? { retry: freezeRetry(captured.retry) } : {}),
    }) as NodeDefOf);
  } catch (cause) {
    return err(validationErr(node.id, `invalid node snapshot: ${safeErrorMessage(cause)}`));
  }
};

const mappedChildEligibility = (mapNodeId: NodeId, child: DagDef): Result<DagDef, FrameworkError> => {
  for (const node of child.nodes) {
    if (node.kind === "map") return err(validationErr(mapNodeId,
      `map '${mapNodeId}' child '${child.id}' contains nested map '${node.id}'; nested maps are unsupported`));
    if (node.humanReview !== undefined) return err(validationErr(mapNodeId,
      `map '${mapNodeId}' child '${child.id}' declares humanReview on '${node.id}'. Fan, GATHER, then put one humanReview node on the gathered array (FR-F1-011)`));
    const se = node.sideEffects;
    if ((se.kind === "reads" && se.extractWitness !== undefined) ||
        (se.kind === "writes" && (se.extractConditionedOn !== undefined || se.extractNewWitness !== undefined))) {
      return err(validationErr(mapNodeId,
        `map '${mapNodeId}' child '${child.id}' node '${node.id}' declares freshness extractors; indexed/epoch witness identity is unsupported`));
    }
  }
  return ok(child);
};

/** Bounded child snapshot: no recursive map or indexed human/witness semantics. */
export const snapshotMappedChild = (mapNodeId: NodeId, child: DagDef): Result<DagDef, FrameworkError> => {
  try {
    const eligible = mappedChildEligibility(mapNodeId, child);
    if (!eligible.ok) return eligible;
    // Capture discriminants before parsing: a getter must not introduce a map
    // after the early refusal and recurse into an unsupported/cyclic graph.
    const captured = { ...child, nodes: child.nodes.map((node) => ({ ...node })) };
    const bounded = mappedChildEligibility(mapNodeId, captured);
    if (!bounded.ok) return bounded;
    const parsed = validateDagShape({ ...captured, nodes: recordFromNodeArray(captured.nodes) }, captured.provenance);
    if (!parsed.ok) return parsed;
    // Eligibility belongs to this exact owned, frozen execution snapshot, not
    // the caller's earlier observations (including nested profile accessors).
    return mappedChildEligibility(mapNodeId, parsed.value);
  } catch (cause) {
    return err(validationErr(mapNodeId, `invalid mapped child: ${safeErrorMessage(cause)}`));
  }
};

/** A map node's fixed profile: only the checkpointer, fan-completion writes, no confidence extractor. */
const checkMapProfile = (node: MapNodeDef): Violation => {
  const id = node.id;
  const requires = node.requires;
  if (!Array.isArray(requires) || requires.length !== 1 || requires[0] !== "checkpointer" || "run" in node) {
    return validationErr(id, `map '${id}' must declare only checkpointer and a mapping descriptor, not run`);
  }
  const sourceFlag = (node as { readonly isSource?: unknown }).isSource;
  const sideEffects = node.sideEffects;
  const confidence = node.confidence as Readonly<Record<PropertyKey, unknown>>;
  if ((sourceFlag !== undefined && sourceFlag !== false) || sideEffects?.kind !== "writes" ||
      sideEffects.resource !== MAP_FAN_RESOURCE || sideEffects.idempotencyKey !== undefined ||
      !isReason(sideEffects.safeToRepeat) ||
      sideEffects.extractConditionedOn !== undefined || sideEffects.extractNewWitness !== undefined ||
      confidence.mode !== "none" || Reflect.ownKeys(confidence).some((key) => key !== "mode")) {
    return validationErr(id,
      `map '${id}' must consume upstream input, write only '${MAP_FAN_RESOURCE}' fan completions, and declare no confidence extractor`);
  }
  return undefined;
};

const snapshotMapping = (node: MapNodeDef): Result<MapNodeDef["mapping"], FrameworkError> => {
  const id = node.id;
  try {
    const profileViolation = checkMapProfile(node);
    if (profileViolation !== undefined) return err(profileViolation);
    const { child, childOutputSchema, reduce, widthFrom, maxWidth, authoredGather } = node.mapping;
    // Read as untrusted: the gate exists for a runtime value that lies about its type.
    const scheduling: unknown = node.mapping.scheduling;
    const validGather = authoredGather === undefined || isAuthoredCollectGather(authoredGather, {
      outputSchema: node.outputSchema,
      childOutputSchema,
      reduce,
    });
    if (typeof widthFrom !== "string" || asWidthFrom(widthFrom) === undefined ||
        asMaxWidth(maxWidth) === undefined || typeof reduce !== "function" ||
        typeof childOutputSchema?.safeParse !== "function" || !validGather) {
      return err(validationErr(id, `map '${id}' requires a valid immutable mapping descriptor`));
    }
    // Authored fan scheduling (AD-8): every producer freezes a parsed value, so an
    // absent or non-object field is a forgery and is refused; a forged field value
    // is refused by parseFanScheduling (AS-029, AS-051).
    if (typeof scheduling !== "object" || scheduling === null || Array.isArray(scheduling)) {
      return err(validationErr(
        id,
        `map '${id}' scheduling must be an object with optional childConcurrency and estimator fields, got ${safeErrorMessage(scheduling)}`,
      ));
    }
    const parsedScheduling = parseFanScheduling(id, scheduling);
    if (!parsedScheduling.ok) return err(parsedScheduling.error);
    const snapshot = snapshotMappedChild(id, child);
    if (!snapshot.ok) return snapshot;
    return ok(Object.freeze({
      child: snapshot.value,
      childOutputSchema,
      reduce,
      widthFrom,
      maxWidth,
      scheduling: parsedScheduling.value,
      ...(authoredGather !== undefined ? { authoredGather } : {}),
    }));
  } catch (cause) {
    return err(validationErr(id, `invalid map '${id}' descriptor: ${safeErrorMessage(cause)}`));
  }
};

/**
 * Bucket `edges` by node id, pre-seeding an empty list for every known node.
 * Edges whose key names no known node are skipped.
 */
const bucketEdgesBy = (
  nodeIds: Iterable<NodeId>,
  edges: readonly EdgeDef[],
  key: (edge: EdgeDef) => string,
  include: (edge: EdgeDef) => boolean = () => true,
): Map<string, EdgeDef[]> => {
  const buckets = new Map<string, EdgeDef[]>();
  for (const id of nodeIds) buckets.set(id, []);
  for (const edge of edges) {
    if (!include(edge)) continue;
    buckets.get(key(edge))?.push(edge);
  }
  return buckets;
};

/** Record key matches node id, and the review deadline and retry numbers are in their domains. */
const checkNodeEntry = ([key, node]: readonly [string, NodeDefOf]): Violation => {
  const keyValid = tryNodeId(key);
  if (!keyValid.ok) return dagErr(`nodes['${key}'] has invalid id: ${keyValid.error}`);
  if (node.id !== key) {
    return validationErr(node.id, `nodes['${key}'] has id '${node.id}' — record key and node.id must match`);
  }
  const decideWithinMs = node.humanReview?.decideWithinMs;
  // An untyped gate skips the helpers' parse. Its run could not be stored, which would show only after a reviewer was asked.
  if (decideWithinMs !== undefined && asReviewWindowMs(decideWithinMs) === undefined) {
    return validationErr(node.id, `node '${node.id}' humanReview.decideWithinMs must be a whole number of milliseconds, at least 1000`);
  }
  if (node.retry === undefined) return undefined;
  // An empty ladder has no attempt-0 delay (`every` passes it vacuously and the
  // compiled default never fires for `[]`); a NaN/negative delay collapses
  // `setTimeout` into a retry spin, and jitter > 1 can invert the delay sign.
  const { backoffMs, jitterRatio } = node.retry;
  if (backoffMs !== undefined && (backoffMs.length === 0 || !backoffMs.every((ms) => Number.isFinite(ms) && ms >= 0))) {
    return validationErr(node.id, `node '${node.id}' retry.backoffMs must be a non-empty ladder of finite non-negative numbers`);
  }
  if (jitterRatio !== undefined && !(Number.isFinite(jitterRatio) && jitterRatio >= 0 && jitterRatio <= 1)) {
    return validationErr(node.id, `node '${node.id}' retry.jitterRatio must be a finite number in [0, 1]`);
  }
  return undefined;
};

/** DAG-level retry budgets are counts: non-negative safe integers keyed by a real node. */
const checkRetryBudgets = (dag: DagDefInput): Violation => {
  for (const [key, limit] of Object.entries(dag.retryLimits ?? {})) {
    // TypeScript erases a branded key on `Record<NodeId, number>`, so a typo can
    // only be caught here; unchecked, `getRetryLimit` silently falls back.
    if (!Object.hasOwn(dag.nodes, key)) {
      return dagErr(`retryLimits['${key}'] names no node in DAG '${dag.id}' — a retry budget for an unknown node would be silently ignored`);
    }
    if (limit === undefined) return dagErr(`retryLimits['${key}'] must be a non-negative safe integer, got undefined`);
    if (!Number.isSafeInteger(limit) || limit < 0) {
      return dagErr(`retryLimits['${key}'] must be a non-negative safe integer, got ${safeErrorMessage(limit)}`);
    }
  }
  const fallback = dag.defaultRetryLimit;
  if (fallback !== undefined && (!Number.isSafeInteger(fallback) || fallback < 0)) {
    return dagErr(`defaultRetryLimit must be a non-negative safe integer, got ${safeErrorMessage(fallback)}`);
  }
  return undefined;
};

/**
 * Parse every endpoint before normalization so malformed raw identifiers stay in
 * the Result channel. `$input` is the virtual request source: legal only as an
 * unconditional `from` (C0).
 */
const parseEdges = (rawEdges: readonly EdgeDefRawInput[]): Result<EdgeDef[], FrameworkError> => {
  const edges: EdgeDef[] = [];
  for (const e of rawEdges) {
    const parsedFrom = isDagInput(e.from) ? ok(DAG_INPUT) : tryNodeId(e.from);
    if (!parsedFrom.ok) return err(dagErr(`edge source '${e.from}' has invalid id: ${parsedFrom.error}`));
    if (isDagInput(e.to)) {
      return err(frameworkError.invalidDagInputEdge(
        { from: e.from, to: e.to },
        `DAG_INPUT ('$input') cannot be an edge target — it is the virtual request source, never a node`,
      ));
    }
    const parsedTo = tryNodeId(e.to);
    if (!parsedTo.ok) return err(dagErr(`edge target '${e.to}' has invalid id: ${parsedTo.error}`));
    if (isDagInput(e.from) && (("when" in e) || ("kind" in e && e.kind === "default"))) {
      return err(frameworkError.invalidDagInputEdge(
        { from: e.from, to: e.to },
        `DAG_INPUT ('$input') edge to '${e.to}' must be unconditional — it carries no routing semantics (no \`when\`, no \`default\`)`,
      ));
    }
    edges.push(normalizeEdge(e, parsedFrom.value, parsedTo.value));
  }
  return ok(edges);
};

/** Defensive at runtime for `as DagDefInput` casts; `DAG_INPUT` is the one legal non-node source. */
const checkEdgeEndpoints = (edges: readonly EdgeDef[], nodeIds: ReadonlySet<NodeId>): Violation =>
  firstViolation(edges, (e) => {
    if (!isDagInput(e.from) && !nodeIds.has(e.from)) {
      return validationErr(e.from, `Edge references unknown source node '${e.from}'`);
    }
    return nodeIds.has(e.to) ? undefined : validationErr(e.to, `Edge references unknown target node '${e.to}'`);
  });

/** At most one edge per (from, to) pair across all variants. */
const checkEdgeUniqueness = (edges: readonly EdgeDef[]): Violation => {
  const seenPairs = new Set<string>();
  return firstViolation(edges, (e) => {
    const key = `${e.from} ${e.to}`;
    if (seenPairs.has(key)) return { kind: "duplicate-edge", fromNodeId: e.from, toNodeId: e.to };
    seenPairs.add(key);
    return undefined;
  });
};

/** A conditional edge carries `{ label, version, check, minConfidence? }`. */
const checkPredicate = (e: EdgeDef): Violation => {
  if (!isConditionalEdge(e)) return undefined;
  const pred = e.when;
  const edge = `Edge '${e.from}' -> '${e.to}'`;
  if (pred === null || typeof pred !== "object" || Array.isArray(pred)) {
    return validationErr(e.from, `${edge} has a malformed predicate — expected an object with { label, check }`);
  }
  const p = pred as { label?: unknown; check?: unknown; version?: unknown; minConfidence?: unknown };
  if (typeof p.label !== "string" || p.label.length === 0) {
    return validationErr(e.from, `${edge} predicate is missing a non-empty 'label'`);
  }
  if (typeof p.version !== "number" || !Number.isInteger(p.version) || p.version < 0) {
    return validationErr(e.from, `${edge} predicate is missing a valid 'version' (non-negative integer)`);
  }
  if (typeof p.check !== "function") return validationErr(e.from, `${edge} predicate is missing a 'check' function`);
  if (p.minConfidence === undefined) return undefined;
  const validBuckets = Object.keys(CONFIDENCE_ORDER) as readonly ConfidenceBucket[];
  const minConfidence = p.minConfidence;
  if (typeof minConfidence === "string" && (validBuckets as readonly string[]).includes(minConfidence)) return undefined;
  return {
    kind: "predicate-malformed",
    nodeId: e.from,
    message: `${edge} predicate has invalid minConfidence '${safeErrorMessage(minConfidence)}' — must be one of: ${validBuckets.join(", ")}`,
  };
};

/**
 * Source / root invariant (C0): no node implicitly receives the DAG input. A node
 * with zero incoming edges (`$input` edges count) must be a source, and a source
 * must be a root whose inputSchema accepts `undefined` — `isSource` and the schema
 * are correlated but not coupled in the `NodeDef` type.
 */
const checkSourceAndRoot = (node: NodeDefOf, inDeg: number): Violation => {
  if (node.isSource === true) {
    if (inDeg > 0) {
      return frameworkError.sourceHasIncoming(
        node.id,
        `Source node '${node.id}' has ${inDeg} incoming edge(s) — a source produces from the context alone and consumes no input. Remove the incoming edge(s), or drop the source form and declare an inputSchema`,
      );
    }
    let acceptsUndefined: boolean;
    try {
      acceptsUndefined = node.inputSchema.safeParse(undefined).success;
    } catch (cause) {
      return validationErr(node.id, `Source node '${node.id}' inputSchema probe threw: ${safeErrorMessage(cause)}`);
    }
    return acceptsUndefined ? undefined : validationErr(
      node.id,
      `Source node '${node.id}' has an inputSchema that rejects \`undefined\` — a source consumes no DAG input, so its inputSchema must be the unit schema (z.void()). Build it with createSourceNode`,
    );
  }
  return inDeg > 0 ? undefined : frameworkError.rootExpectsInput(
    node.id,
    `Node '${node.id}' has no incoming edges but is not a source node — under 0.2.0 no node implicitly receives the DAG input. Make it a source (build it with createSourceNode) if it needs none, or feed the request explicitly with a { from: DAG_INPUT, to: '${node.id}' } edge`,
  );
};

/** Else-totality: a node with any conditional out-edge has exactly one default out-edge, and only then. */
const checkElseTotality = (id: NodeId, out: readonly EdgeDef[], exhaustive: boolean): Violation => {
  const guarded = out.filter(isConditionalEdge).length;
  const defaults = out.filter(isDefaultEdge).length;
  if (exhaustive) return undefined;
  if (guarded === 0) {
    return defaults > 0
      ? validationErr(id, `Node '${id}' has a default edge but no conditional out-edges — drop the default`)
      : undefined;
  }
  return defaults === 1 ? undefined : { kind: "missing-default-edge", nodeId: id };
};

const checkExhaustiveMetadata = (
  node: NodeDefOf,
  values: readonly string[],
  enumValues: readonly string[],
): Violation => {
  const expected = new Set(enumValues);
  const declared = new Set(values);
  if (values.length !== expected.size || declared.size !== expected.size || values.some((v) => !expected.has(v))) {
    return validationErr(node.id, `Exhaustive router node '${node.id}' metadata must list exactly its enum values`);
  }
  return undefined;
};

const checkExhaustiveEdges = (
  node: NodeDefOf,
  out: readonly EdgeDef[],
  enumValues: readonly string[],
): Violation => {
  if (out.some(isDefaultEdge)) {
    return validationErr(node.id, `Exhaustive router node '${node.id}' must not have a default edge`);
  }
  const guarded = out.filter(isConditionalEdge);
  if (guarded.length === 0) {
    return validationErr(node.id, `Exhaustive router node '${node.id}' has no conditional out-edges`);
  }
  const seen = new Set<string>();
  for (const e of guarded) {
    const label = e.when.label;
    if (!enumValues.includes(label)) {
      return validationErr(node.id, `Exhaustive router node '${node.id}' has case '${label}' outside its enum`);
    }
    if (seen.has(label)) {
      return validationErr(node.id, `Exhaustive router node '${node.id}' has duplicate case '${label}'`);
    }
    seen.add(label);
  }
  const missing = enumValues.filter((value) => !seen.has(value));
  return missing.length === 0
    ? undefined
    : validationErr(node.id, `Exhaustive router node '${node.id}' is missing cases for: ${missing.map((v) => `'${v}'`).join(", ")}`);
};

const checkExhaustiveRouters = (
  nodes: readonly NodeDefOf[],
  outgoingByNode: ReadonlyMap<string, readonly EdgeDef[]>,
  exhaustiveRouters: Readonly<Record<string, readonly string[]>> | undefined,
): Violation => {
  if (exhaustiveRouters === undefined) return undefined;
  const byId = new Map(nodes.map((node) => [String(node.id), node]));
  for (const [rawId, values] of Object.entries(exhaustiveRouters)) {
    const parsedId = tryNodeId(rawId);
    if (!parsedId.ok) return dagErr(`exhaustiveRouters key '${rawId}' has invalid node id: ${parsedId.error}`);
    const node = byId.get(rawId);
    if (node === undefined) return validationErr(parsedId.value, `exhaustiveRouters names unknown node '${rawId}'`);
    const enumValues = enumValuesOf(node.outputSchema);
    if (enumValues === undefined) {
      return validationErr(node.id, `Exhaustive router node '${node.id}' must have a z.enum(...) outputSchema`);
    }
    const metadataViolation = checkExhaustiveMetadata(node, values, enumValues);
    if (metadataViolation !== undefined) return metadataViolation;
    const edgeViolation = checkExhaustiveEdges(node, outgoingByNode.get(String(node.id)) ?? [], enumValues);
    if (edgeViolation !== undefined) return edgeViolation;
  }
  return undefined;
};

/**
 * A node can run again after its effect happened, so an effect declares a key or
 * why a repeat is harmless. A model call changes nothing and needs neither. A
 * map's profile is fixed (`checkMapProfile`).
 */
const checkRepeatDeclared = (node: NodeDefOf): Violation => {
  if (node.kind === "map") return undefined;
  const sideEffects = node.sideEffects as Readonly<Record<string, unknown>>;
  if (node.kind === "llm" && sideEffects.kind === "external-call" && declaresNoRepeat(sideEffects)) return undefined;
  const problem = repeatProblem(sideEffects);
  return problem === undefined ? undefined : validationErr(node.id, `Node '${node.id}' ${problem}`);
};

/** A writes node declaring one freshness extractor must declare its twin. */
const checkFreshnessExtractors = (node: NodeDefOf): Violation => {
  const se = node.sideEffects;
  if (se.kind !== "writes") return undefined;
  const missing = (declared: string, absent: string): FrameworkError =>
    validationErr(node.id, `Node '${node.id}' declares ${declared} but is missing ${absent}`);
  if (se.extractNewWitness && !se.extractConditionedOn) return missing("extractNewWitness", "extractConditionedOn");
  if (se.extractConditionedOn && !se.extractNewWitness) return missing("extractConditionedOn", "extractNewWitness");
  return undefined;
};

/**
 * Whether every possible route activates the output. Used when there are too
 * many routes to enumerate: a node can be avoided when its unconditional
 * descendants can, and a router (a node with conditional/default branches) can
 * be avoided only when some branch can. A route avoids the output when every
 * initially active node can be avoided.
 */
const outputAlwaysActiveOnEveryRoute = (
  outputNodeId: NodeId,
  nodes: readonly NodeDefOf[],
  edges: readonly EdgeDef[],
  waves: readonly (readonly NodeId[])[],
): boolean => {
  const graph = { nodes, edges };
  const unconditional = computeUnconditionalAdj(graph);
  const outgoing = computeOutgoingByNode(graph);
  const avoidable = new Map<NodeId, boolean>();
  for (let w = waves.length - 1; w >= 0; w--) {
    for (const id of waves[w] ?? []) {
      if (id === outputNodeId) {
        avoidable.set(id, false);
        continue;
      }
      const unconditionalSafe = (unconditional.get(id) ?? []).every((to) => avoidable.get(to) === true);
      const branches = (outgoing.get(id) ?? []).filter((edge) => !isUnconditionalEdge(edge));
      const oneBranchSafe = branches.length === 0 || branches.some((edge) => avoidable.get(edge.to) === true);
      avoidable.set(id, unconditionalSafe && oneBranchSafe);
    }
  }
  const initial = seedInitialActiveSet({ nodes, edges });
  return [...initial].some((id) => avoidable.get(id) === false);
};

/**
 * The output must be activated on every possible route: every conditional and
 * default branch must either contain it or rejoin a path that does. `$input`
 * edges impose no ordering, so a node fed only by `$input` is an entry.
 */
const checkOutputReachable = (
  outputNodeId: NodeId,
  nodes: readonly NodeDefOf[],
  edges: readonly EdgeDef[],
  waves: readonly (readonly NodeId[])[],
): Violation => {
  const activeSets = possibleActiveSets({ nodes, edges });
  const guaranteed = activeSets === undefined
    ? outputAlwaysActiveOnEveryRoute(outputNodeId, nodes, edges, waves)
    : activeSets.every((active) => active.has(outputNodeId));
  if (guaranteed) return undefined;
  const nodeIds = new Set(nodes.map(({ id }) => id));
  return {
    kind: "output-unreachable-under-routing",
    outputNodeId,
    missedFromNode: nodeId(routingFrontier(outputNodeId, nodeIds, edges)),
  };
};

/**
 * Walk backward from the output along unconditional + default edges to the first
 * node with no such inbound: where routing diverged from the output (the cause,
 * not the symptom).
 */
const routingFrontier = (outputNodeId: NodeId, nodeIds: ReadonlySet<NodeId>, edges: readonly EdgeDef[]): string => {
  const incoming = bucketEdgesBy(nodeIds, edges, (e) => e.to, (e) => !isConditionalEdge(e) && !isDagInput(e.from));
  const visited = new Set<string>();
  const queue: string[] = [outputNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const ins = incoming.get(cur) ?? [];
    if (ins.length === 0) return cur;
    for (const e of ins) {
      if (!visited.has(e.from)) queue.push(e.from);
    }
  }
  return outputNodeId;
};

/**
 * An edge whose consumer refuses every value its producer returns has never
 * worked. One that refuses only some may work in practice, so `fugue lint`
 * reports it and the DAG still loads.
 */
const checkEdgesCanWork = (dag: DagDef): Violation => {
  const broken = checkEdgeSchemas(dag).filter(isEdgeSchemaMismatch).find(({ fit }) => fit.rejects === "every");
  return broken === undefined
    ? undefined
    : frameworkError.validation(broken.nodeId, describeEdgeSchemaMismatch(broken), broken.fit.path.join(".") || undefined);
};

/** Every rule about how the nodes and edges fit together. */
const checkGraph = (
  dagId: string,
  nodes: readonly NodeDefOf[],
  edges: DagDef["edges"],
  outputNodeId: NodeId | undefined,
  exhaustiveRouters: Readonly<Record<string, readonly string[]>> | undefined,
): Violation => {
  const nodeIds = new Set(nodes.map(({ id }) => id));
  const incomingCount = new Map<NodeId, number>();
  for (const e of edges) incomingCount.set(e.to, (incomingCount.get(e.to) ?? 0) + 1);
  const outgoingByNode = bucketEdgesBy(nodeIds, edges, (e) => e.from);
  const isExhaustive = (id: NodeId): boolean =>
    exhaustiveRouters !== undefined && Object.hasOwn(exhaustiveRouters, String(id));

  const structural =
    checkEdgeEndpoints(edges, nodeIds) ??
    checkEdgeUniqueness(edges) ??
    firstViolation(edges, checkPredicate) ??
    firstViolation(nodes, (node) => checkSourceAndRoot(node, incomingCount.get(node.id) ?? 0)) ??
    checkExhaustiveRouters(nodes, outgoingByNode, exhaustiveRouters) ??
    firstViolation(nodeIds, (id) => checkElseTotality(id, outgoingByNode.get(id) ?? [], isExhaustive(id))) ??
    (outputNodeId !== undefined && !nodeIds.has(outputNodeId)
      ? validationErr(outputNodeId, `outputNodeId '${outputNodeId}' is not a node in DAG '${dagId}'`)
      : undefined) ??
    firstViolation(nodes, checkRepeatDeclared) ??
    firstViolation(nodes, checkFreshnessExtractors);
  if (structural !== undefined) return structural;

  const sorted = topoSort({ nodes, edges });
  if (!sorted.ok) return sorted.error;

  return outputNodeId === undefined
    ? undefined
    : checkOutputReachable(outputNodeId, nodes, edges, sorted.value);
};

/**
 * Structural validation of a `DagDefInput`. On success, brands the input as a
 * runtime-shaped `DagDef` (nodes-as-array). The brand is the only path by which
 * `runDag` / `runDagStateful` accept a DAG, so this (or `defineDag`) is the
 * single mandatory soundness gate. Topology rules follow ADR 0015 + ADR 0017:
 * edges are the single source of wiring truth.
 */
export const validateDagShape = (
  input: DagDefInput,
  provenance?: DagDef["provenance"],
): Result<DagDef, FrameworkError> => {
  const capture = captureDagInput(input);
  if (!capture.ok) return capture;
  const dag = capture.value;
  const parsedDagId = tryDagId(dag.id);
  if (!parsedDagId.ok) return err(dagErr(parsedDagId.error));

  const entries = Object.entries(dag.nodes) as [string, NodeDefOf][];
  if (entries.length === 0) return err(dagErr(`DAG '${dag.id}' has no nodes`));
  const entryViolation = firstViolation(entries, checkNodeEntry) ?? checkRetryBudgets(dag);
  if (entryViolation !== undefined) return err(entryViolation);

  const nodes = entries.map(([, node]) => node);

  const parsedOutputNodeId = dag.outputNodeId === undefined ? undefined : tryNodeId(dag.outputNodeId);
  if (parsedOutputNodeId !== undefined && !parsedOutputNodeId.ok) {
    return err(dagErr(`outputNodeId '${dag.outputNodeId}' has invalid id: ${parsedOutputNodeId.error}`));
  }
  const outputNodeId = parsedOutputNodeId?.value;

  const parsedEdges = parseEdges(dag.edges as readonly EdgeDefRawInput[]);
  if (!parsedEdges.ok) return parsedEdges;
  const edges = parsedEdges.value;

  const violation = checkGraph(dag.id, nodes, edges, outputNodeId, dag.exhaustiveRouters);
  if (violation !== undefined) return err(violation);

  // This parser is the sole brand issuer: snapshot every validated collection so
  // caller-owned objects cannot mutate the proof after it is issued.
  const snapshots: NodeDefOf[] = [];
  for (const node of nodes) {
    const snapshot = snapshotNode(node);
    if (!snapshot.ok) return snapshot;
    snapshots.push(snapshot.value);
  }
  const judges = snapshotEvalJudges(dag);
  if (!judges.ok) return judges;
  const parsed = Object.freeze({
    id: parsedDagId.value,
    nodes: Object.freeze(snapshots),
    edges: Object.freeze(edges.map(snapshotEdge)),
    ...(outputNodeId !== undefined ? { outputNodeId } : {}),
    ...(judges.value !== undefined ? { evalJudges: judges.value } : {}),
    ...(dag.retryLimits !== undefined ? { retryLimits: Object.freeze({ ...dag.retryLimits }) } : {}),
    ...(dag.defaultRetryLimit !== undefined ? { defaultRetryLimit: dag.defaultRetryLimit } : {}),
    ...(dag.exhaustiveRouters !== undefined ? { exhaustiveRouters: dag.exhaustiveRouters } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
  }) as DagDef;
  const brokenEdge = checkEdgesCanWork(parsed);
  return brokenEdge === undefined ? ok(parsed) : err(brokenEdge);
};

/** Converts array-shape nodes to the authoring record (re-exported via `executor/`). */
export const recordFromNodeArray = (
  nodes: DagDef["nodes"],
): NodesRecord => Object.fromEntries(nodes.map((node) => [node.id, node]));

/** Re-parse retry overrides through the one DagDef soundness gate. */
export const withRetryLimits = (
  dag: DagDef,
  limits: Readonly<Record<string, number>>,
): Result<DagDef, FrameworkError> => {
  const retryLimits = mergeRetryLimits(dag.retryLimits, limits);
  if (!retryLimits.ok) return retryLimits;
  return validateDagShape({
    id: dag.id,
    nodes: recordFromNodeArray(dag.nodes),
    edges: dag.edges,
    ...(dag.outputNodeId !== undefined ? { outputNodeId: dag.outputNodeId } : {}),
    ...(dag.evalJudges !== undefined ? { evalJudges: dag.evalJudges } : {}),
    retryLimits: retryLimits.value,
    ...(dag.defaultRetryLimit !== undefined ? { defaultRetryLimit: dag.defaultRetryLimit } : {}),
    ...(dag.exhaustiveRouters !== undefined ? { exhaustiveRouters: dag.exhaustiveRouters } : {}),
  }, dag.provenance);
};
