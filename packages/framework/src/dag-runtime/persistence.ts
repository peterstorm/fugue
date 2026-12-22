// JobLike persistence adapter for DagMachineContext.
//
// The runtime context carries closure/derived fields (`dag`, `incomingByNode`,
// `outgoingByNode`, `nodeById`) that cannot survive JSON serialization.
// `wrapDagJobLike` strips them on write and re-injects them from the live DAG on
// read, and stamps the DAG's fingerprint and behaviour manifest so a resume
// against an incompatible redeploy fails with `checkpoint-version-mismatch`
// (pass-4 plan §4.6, ADR-0116).

import type { JobLike, KernelCheckpoint } from "../state-machine/types.js";
import type {
  DagPhase,
  DagEvent,
  DagMachineContext,
  DagMachineContextPersisted,
  PersistedEdgeDef,
} from "./types.js";
import type { DagDef } from "../types/dag.js";
import type { Confidence } from "../types/confidence.js";
import { tryConfidence } from "../types/confidence.js";
import type { Witness } from "../types/witness.js";
import { __brandFreshnessExecutionEpoch, __brandWitness, isWitnessKind } from "../types/witness.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeId, RunId } from "../types/ids.js";
import { DAG_INPUT, tryNodeId } from "../types/ids.js";
import { type Result, ok, err } from "../types/result.js";
import { dagFingerprint } from "../checkpoint/fingerprint.js";
import {
  behaviourManifest,
  diffBehaviour,
  keepKnownPrompts,
  manifestContractHash,
  parseBehaviourManifest,
  unresolvedPrompts,
  type BehaviourManifest,
} from "../checkpoint/behaviour-manifest.js";
import { type BehaviourChange, BehaviourChangeSchema } from "../types/behaviour-change.js";
import type { PromptAccess } from "../types/node.js";
import { computeIncomingByNode, computeOutgoingByNode, computeUnconditionalAdj, reviewPromptsOf } from "../shared/topology.js";
import { asNonEmptyString } from "../types/non-empty-string.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

/**
 * The shape that lives in the durable backend. `__dagFingerprint` is optional
 * only for caller-owned fresh or legacy in-memory snapshots; durable seed
 * writers must use `persistDagContext`.
 */
export type PersistedDagContext = DagMachineContextPersisted & {
  readonly __dagFingerprint?: string;
  /** What the checkpoint assumes about its DAG (ADR-0116); absent before that, and checked by topology only. */
  readonly __behaviourManifest?: BehaviourManifest;
  /** Every accepted behaviour change this run resumed across, oldest first. */
  readonly __behaviourChanges?: readonly BehaviourChange[];
};

/** What a stored checkpoint was held to before its run may continue. */
export type ResumeCheck =
  /** Unstamped: a fresh job. */
  | { readonly against: "nothing" }
  /** No comparable manifest. */
  | { readonly against: "topology" }
  | {
      readonly against: "manifest";
      /** The changes the run continues across. */
      readonly changes: readonly BehaviourChange[];
      /** The nodes whose prompt could not be resolved, and so was not compared. */
      readonly unresolvedPrompts: readonly string[];
    };

/** A job whose checkpoint may run under the live DAG; it exists only once that was checked. */
export interface WrappedDagJobLike {
  readonly job: JobLike<DagPhase, unknown, DagMachineContext>;
  readonly checked: ResumeCheck;
}

type UnknownRecord = Readonly<Record<string, unknown>>;
type RetryConfig = {
  readonly backoffMs: readonly number[];
  readonly jitterRatio: number;
};

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseArray = <T>(
  value: unknown,
  path: string,
  parseItem: (raw: unknown, itemPath: string) => Result<T, string>,
): Result<readonly T[], string> => {
  if (!Array.isArray(value)) return err(`${path} must be an array`);
  const parsed: T[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = parseItem(value[index], `${path}[${index}]`);
    if (!item.ok) return item;
    parsed.push(item.value);
  }
  return ok(parsed);
};

const parseNodeIdValue = (
  value: unknown,
  path: string,
  allowDagInput = false,
): Result<NodeId, string> => {
  if (allowDagInput && value === DAG_INPUT) return ok(DAG_INPUT);
  if (typeof value !== "string") return err(`${path} must be a node id string`);
  const parsed = tryNodeId(value);
  return parsed.ok ? parsed : err(`${path}: ${parsed.error}`);
};

const parseNodeIdArray = (value: unknown, path: string): Result<readonly NodeId[], string> =>
  parseArray(value, path, parseNodeIdValue);

const parseNodeIdSet = (
  value: unknown,
  path: string,
): Result<ReadonlySet<NodeId>, string> => {
  if (!(value instanceof Set)) return err(`${path} must be a Set`);
  const parsed = new Set<NodeId>();
  let index = 0;
  for (const raw of value) {
    const node = parseNodeIdValue(raw, `${path}[${index}]`);
    if (!node.ok) return node;
    parsed.add(node.value);
    index += 1;
  }
  return ok(parsed);
};

const parseNodeIdMap = <T>(
  value: unknown,
  path: string,
  parseValue: (raw: unknown, valuePath: string) => Result<T, string>,
  allowDagInputKeys = false,
): Result<ReadonlyMap<NodeId, T>, string> => {
  if (!(value instanceof Map)) return err(`${path} must be a Map`);
  const parsed = new Map<NodeId, T>();
  let index = 0;
  for (const [rawKey, rawValue] of value) {
    const key = parseNodeIdValue(rawKey, `${path}.key[${index}]`, allowDagInputKeys);
    if (!key.ok) return key;
    const item = parseValue(rawValue, `${path}.value[${index}]`);
    if (!item.ok) return item;
    parsed.set(key.value, item.value);
    index += 1;
  }
  return ok(parsed);
};

const parseRetryConfig = (value: unknown, path: string): Result<RetryConfig, string> => {
  if (!isRecord(value) || !Array.isArray(value.backoffMs)) {
    return err(`${path} must carry a backoffMs array and jitterRatio`);
  }
  if (
    value.backoffMs.length === 0 ||
    !value.backoffMs.every((delay) => typeof delay === "number" && Number.isFinite(delay) && delay >= 0)
  ) {
    return err(`${path}.backoffMs must be a non-empty array of finite non-negative numbers`);
  }
  if (
    typeof value.jitterRatio !== "number" ||
    !Number.isFinite(value.jitterRatio) ||
    value.jitterRatio < 0 ||
    value.jitterRatio > 1
  ) {
    return err(`${path}.jitterRatio must be a finite number in [0, 1]`);
  }
  return ok({ backoffMs: [...value.backoffMs], jitterRatio: value.jitterRatio });
};

const parseRetryCount = (value: unknown, path: string): Result<number, string> =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? ok(value)
    : err(`${path} must be a non-negative safe integer`);

const parseNonEmptyString = (value: unknown, path: string): Result<NonEmptyString, string> => {
  if (typeof value !== "string") return err(`${path} must be a string`);
  const parsed = asNonEmptyString(value);
  return parsed === undefined ? err(`${path} must be non-blank`) : ok(parsed);
};

const parseConfidenceValue = (
  value: unknown,
  path: string,
): Result<Confidence | null, string> => {
  if (value === null) return ok(null);
  if (!isRecord(value) || typeof value.bucket !== "string" || typeof value.source !== "string") {
    return err(`${path} must be null or a confidence record`);
  }
  const raw = value.raw;
  if (raw !== undefined && typeof raw !== "number" && typeof raw !== "string") {
    return err(`${path}.raw must be a number or string when present`);
  }
  const parsed = tryConfidence(value.bucket, value.source, raw);
  return parsed.ok ? parsed : err(`${path}: ${parsed.error}`);
};

const parseWitness = (value: unknown, path: string): Result<Witness, string> => {
  if (!isRecord(value)) return err(`${path} must be a witness record`);
  if (!isWitnessKind(value.kind)) return err(`${path}.kind is invalid`);
  if (typeof value.resource !== "string" || value.resource.length === 0) {
    return err(`${path}.resource must be a non-empty string`);
  }
  if (typeof value.value !== "string" || value.value.length === 0) {
    return err(`${path}.value must be a non-empty string`);
  }
  return ok(__brandWitness({
    kind: value.kind,
    resource: value.resource,
    value: value.value,
  }));
};

const parsePriorWitnesses = (value: unknown): Result<ReadonlyMap<string, Witness>, string> => {
  if (!(value instanceof Map)) return err("context.priorWitnesses must be a Map");
  const parsed = new Map<string, Witness>();
  let index = 0;
  for (const [rawResource, rawWitness] of value) {
    if (typeof rawResource !== "string" || rawResource.length === 0) {
      return err(`context.priorWitnesses.key[${index}] must be a non-empty string`);
    }
    const witness = parseWitness(rawWitness, `context.priorWitnesses.value[${index}]`);
    if (!witness.ok) return witness;
    if (witness.value.resource !== rawResource) {
      return err(`context.priorWitnesses.value[${index}].resource must match its map key`);
    }
    parsed.set(rawResource, witness.value);
    index += 1;
  }
  return ok(parsed);
};

const parseWaves = (value: unknown): Result<readonly (readonly NodeId[])[], string> =>
  parseArray(value, "context.waves", parseNodeIdArray);

const parseEdge = (raw: unknown, path: string): Result<PersistedEdgeDef, string> => {
  if (!isRecord(raw)) return err(`${path} must be a record`);
  const from = parseNodeIdValue(raw.from, `${path}.from`, true);
  if (!from.ok) return from;
  const to = parseNodeIdValue(raw.to, `${path}.to`);
  if (!to.ok) return to;
  if (raw.kind !== "unconditional" && raw.kind !== "conditional" && raw.kind !== "default") {
    return err(`${path}.kind is invalid`);
  }
  if (from.value === DAG_INPUT && raw.kind !== "unconditional") {
    return err(`${path} may use DAG_INPUT only for an unconditional edge`);
  }
  return ok({ from: from.value, to: to.value, kind: raw.kind });
};

const parseEdges = (value: unknown): Result<readonly PersistedEdgeDef[], string> =>
  parseArray(value, "context.edges", parseEdge);

const parseRetryLimits = (value: unknown): Result<Readonly<Record<string, number>> | undefined, string> => {
  if (value === undefined) return ok(undefined);
  if (!isRecord(value)) return err("context.retryLimits must be a record or undefined");
  const limits: Record<string, number> = {};
  for (const [rawNodeId, rawLimit] of Object.entries(value)) {
    const node = parseNodeIdValue(rawNodeId, `context.retryLimits.${rawNodeId}`);
    if (!node.ok) return node;
    const limit = parseRetryCount(rawLimit, `context.retryLimits.${rawNodeId}`);
    if (!limit.ok) return limit;
    limits[node.value] = limit.value;
  }
  return ok(limits);
};

const parseOptionalRetryLimit = (value: unknown): Result<number | undefined, string> =>
  value === undefined ? ok(undefined) : parseRetryCount(value, "context.defaultRetryLimit");

const parseOptionalOutputNodeId = (value: unknown): Result<NodeId | undefined, string> =>
  value === undefined ? ok(undefined) : parseNodeIdValue(value, "context.outputNodeId");

type PersistedFields<K extends keyof PersistedDagContext> = Result<Pick<PersistedDagContext, K>, string>;

const REQUIRED_CONTEXT_FIELDS = [
  "waves",
  "edges",
  "unconditionalAdj",
  "outputNodeId",
  "retries",
  "retryConfigs",
  "defaultRetryLimit",
  "retryLimits",
  "humanReviewNodeIds",
  "humanReviewPrompts",
  "activeNodeIds",
  "confidenceByNode",
  "outputs",
  "initialInput",
  "priorWitnesses",
  "freshnessCompletedNodeIds",
  "freshnessExecutionEpoch",
] as const;

// Topology: the wave plan, the edges and the adjacency derived from them.
const parseTopologyFields = (
  value: UnknownRecord,
): PersistedFields<"waves" | "edges" | "unconditionalAdj" | "outputNodeId"> => {
  const waves = parseWaves(value.waves);
  if (!waves.ok) return waves;
  const edges = parseEdges(value.edges);
  if (!edges.ok) return edges;
  const unconditionalAdj = parseNodeIdMap(value.unconditionalAdj, "context.unconditionalAdj", parseNodeIdArray);
  if (!unconditionalAdj.ok) return unconditionalAdj;
  const outputNodeId = parseOptionalOutputNodeId(value.outputNodeId);
  if (!outputNodeId.ok) return outputNodeId;
  return ok({
    waves: waves.value,
    edges: edges.value,
    unconditionalAdj: unconditionalAdj.value,
    outputNodeId: outputNodeId.value,
  });
};

// Retry bookkeeping: counters, per-node configs and limits.
const parseRetryFields = (
  value: UnknownRecord,
): PersistedFields<"retries" | "retryConfigs" | "defaultRetryLimit" | "retryLimits"> => {
  const retries = parseNodeIdMap(value.retries, "context.retries", parseRetryCount);
  if (!retries.ok) return retries;
  const retryConfigs = parseNodeIdMap(value.retryConfigs, "context.retryConfigs", parseRetryConfig);
  if (!retryConfigs.ok) return retryConfigs;
  const defaultRetryLimit = parseOptionalRetryLimit(value.defaultRetryLimit);
  if (!defaultRetryLimit.ok) return defaultRetryLimit;
  const retryLimits = parseRetryLimits(value.retryLimits);
  if (!retryLimits.ok) return retryLimits;
  return ok({
    retries: retries.value,
    retryConfigs: retryConfigs.value,
    defaultRetryLimit: defaultRetryLimit.value,
    retryLimits: retryLimits.value,
  });
};

// Run progress: review gates, active nodes, confidences and node outputs.
const parseProgressFields = (
  value: UnknownRecord,
): PersistedFields<
  "humanReviewNodeIds" | "humanReviewPrompts" | "activeNodeIds" | "confidenceByNode" | "outputs"
> => {
  const humanReviewNodeIds = parseNodeIdSet(value.humanReviewNodeIds, "context.humanReviewNodeIds");
  if (!humanReviewNodeIds.ok) return humanReviewNodeIds;
  const humanReviewPrompts = parseNodeIdMap(
    value.humanReviewPrompts,
    "context.humanReviewPrompts",
    parseNonEmptyString,
  );
  if (!humanReviewPrompts.ok) return humanReviewPrompts;
  const activeNodeIds = parseNodeIdSet(value.activeNodeIds, "context.activeNodeIds");
  if (!activeNodeIds.ok) return activeNodeIds;
  const confidenceByNode = parseNodeIdMap(value.confidenceByNode, "context.confidenceByNode", parseConfidenceValue);
  if (!confidenceByNode.ok) return confidenceByNode;
  const outputs = parseNodeIdMap(value.outputs, "context.outputs", (raw) => ok(raw), true);
  if (!outputs.ok) return outputs;
  return ok({
    humanReviewNodeIds: humanReviewNodeIds.value,
    humanReviewPrompts: humanReviewPrompts.value,
    activeNodeIds: activeNodeIds.value,
    confidenceByNode: confidenceByNode.value,
    outputs: outputs.value,
  });
};

// Freshness: prior witnesses, completed nodes and the execution epoch.
const parseFreshnessFields = (
  value: UnknownRecord,
): PersistedFields<"priorWitnesses" | "freshnessCompletedNodeIds" | "freshnessExecutionEpoch"> => {
  const priorWitnesses = parsePriorWitnesses(value.priorWitnesses);
  if (!priorWitnesses.ok) return priorWitnesses;
  const freshnessCompletedNodeIds = parseNodeIdSet(
    value.freshnessCompletedNodeIds,
    "context.freshnessCompletedNodeIds",
  );
  if (!freshnessCompletedNodeIds.ok) return freshnessCompletedNodeIds;
  const freshnessExecutionEpoch = parseRetryCount(
    value.freshnessExecutionEpoch,
    "context.freshnessExecutionEpoch",
  );
  if (!freshnessExecutionEpoch.ok) return freshnessExecutionEpoch;
  return ok({
    priorWitnesses: priorWitnesses.value,
    freshnessCompletedNodeIds: freshnessCompletedNodeIds.value,
    freshnessExecutionEpoch: __brandFreshnessExecutionEpoch(freshnessExecutionEpoch.value),
  });
};

const parseDagFingerprint = (value: UnknownRecord): Result<string | undefined, string> => {
  const fingerprint = value.__dagFingerprint;
  if (fingerprint !== undefined && (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    return err("context.__dagFingerprint must be a lowercase sha256 hex string when present");
  }
  return ok(fingerprint);
};

type StampFields = "__dagFingerprint" | "__behaviourManifest" | "__behaviourChanges";

/** What a checkpoint says about the DAG that wrote it. A manifest of another version is dropped. */
const parseStampFields = (value: UnknownRecord): PersistedFields<StampFields> => {
  const fingerprint = parseDagFingerprint(value);
  if (!fingerprint.ok) return fingerprint;
  const stored = value.__behaviourManifest;
  if (fingerprint.value === undefined && stored !== undefined) {
    return err("context.__behaviourManifest requires context.__dagFingerprint");
  }
  const manifest = stored === undefined ? ok(undefined) : parseBehaviourManifest(stored);
  if (!manifest.ok) return err(`context.__behaviourManifest ${manifest.error}`);
  const changes = BehaviourChangeSchema.array().optional().safeParse(value.__behaviourChanges);
  if (!changes.success) return err("context.__behaviourChanges must be an array of behaviour changes when present");
  return ok({
    ...(fingerprint.value === undefined ? {} : { __dagFingerprint: fingerprint.value }),
    ...(manifest.value === undefined ? {} : { __behaviourManifest: manifest.value }),
    ...(changes.data === undefined ? {} : { __behaviourChanges: changes.data }),
  });
};

/** Parse durable DAG context bytes into the complete closure-free context. */
export const parsePersistedDagContext = (value: unknown): Result<PersistedDagContext, string> => {
  if (!isRecord(value)) return err("context must be a record");
  const missing = REQUIRED_CONTEXT_FIELDS.find((field) => !Object.hasOwn(value, field));
  if (missing !== undefined) return err(`context is missing required field '${missing}'`);

  const topology = parseTopologyFields(value);
  if (!topology.ok) return topology;
  const retry = parseRetryFields(value);
  if (!retry.ok) return retry;
  const progress = parseProgressFields(value);
  if (!progress.ok) return progress;
  const freshness = parseFreshnessFields(value);
  if (!freshness.ok) return freshness;
  const stamp = parseStampFields(value);
  if (!stamp.ok) return stamp;

  return ok({
    ...topology.value,
    ...retry.value,
    ...progress.value,
    initialInput: value.initialInput,
    ...freshness.value,
    ...stamp.value,
  });
};

/** Extract the plain-data fields from a full `DagMachineContext`. */
export const stripNonPersistable = (
  ctx: DagMachineContext,
): DagMachineContextPersisted => ({
  waves: ctx.waves,
  outputs: ctx.outputs,
  retries: ctx.retries,
  initialInput: ctx.initialInput,
  activeNodeIds: ctx.activeNodeIds,
  retryConfigs: ctx.retryConfigs,
  outputNodeId: ctx.outputNodeId,
  defaultRetryLimit: ctx.defaultRetryLimit,
  retryLimits: ctx.retryLimits,
  humanReviewNodeIds: ctx.humanReviewNodeIds,
  humanReviewPrompts: ctx.humanReviewPrompts,
  edges: ctx.edges.map(({ from, to, kind }) => ({ from, to, kind })),
  unconditionalAdj: ctx.unconditionalAdj,
  confidenceByNode: ctx.confidenceByNode,
  priorWitnesses: ctx.priorWitnesses,
  freshnessCompletedNodeIds: ctx.freshnessCompletedNodeIds,
  freshnessExecutionEpoch: ctx.freshnessExecutionEpoch,
});

/** The identity of the DAG a checkpoint is written under. */
type DagStamp = Required<Pick<PersistedDagContext, "__dagFingerprint" | "__behaviourManifest">>;

const stampOf = (dag: DagDef, prompts: PromptAccess | null): DagStamp => ({
  __dagFingerprint: dagFingerprint(dag),
  __behaviourManifest: behaviourManifest(dag, prompts),
});

const stampContext = (ctx: DagMachineContext, stamp: DagStamp): PersistedDagContext =>
  ({ ...stripNonPersistable(ctx), ...stamp });

/**
 * Project a live DAG context into its durable representation, stamped in the
 * same pure step so a seed and later checkpoints cannot disagree on the DAG.
 * Pass the prompts the run will read; `null` leaves registry prompts unknown
 * until the run's first checkpoint.
 */
export const persistDagContext = (
  ctx: DagMachineContext,
  dag: DagDef,
  prompts: PromptAccess | null,
): PersistedDagContext => stampContext(ctx, stampOf(dag, prompts));

const mismatch = (
  runId: RunId,
  expected: string,
  actual: string,
  [first, ...rest]: readonly BehaviourChange[],
): Result<never, FrameworkError> => err({
  kind: "checkpoint-version-mismatch",
  runId,
  expected,
  actual,
  ...(first === undefined ? {} : { changes: [first, ...rest] }),
});

/**
 * Decide whether a stored checkpoint may resume under the live DAG. No
 * fingerprint means a fresh job; no manifest means one from before ADR-0116 or
 * of another manifest version, held to its topology only.
 */
const checkBehaviour = (
  { __dagFingerprint: actual, __behaviourManifest: manifest }: Pick<PersistedDagContext, StampFields>,
  live: DagStamp,
  runId: RunId,
): Result<ResumeCheck, FrameworkError> => {
  if (actual === undefined) return ok({ against: "nothing" });
  const { refused, recorded } = manifest === undefined
    ? { refused: [], recorded: [] }
    : diffBehaviour(manifest, live.__behaviourManifest);
  if (actual !== live.__dagFingerprint) return mismatch(runId, live.__dagFingerprint, actual, refused);
  if (manifest === undefined) return ok({ against: "topology" });
  return refused.length > 0
    ? mismatch(runId, manifestContractHash(live.__behaviourManifest), manifestContractHash(manifest), refused)
    : ok({ against: "manifest", changes: recorded, unresolvedPrompts: unresolvedPrompts(live.__behaviourManifest) });
};

/** The live stamp, keeping the stored prompt hash of a node whose prompt is not known now. */
const stampOver = (known: DagStamp["__behaviourManifest"] | undefined, live: DagStamp): DagStamp =>
  known === undefined ? live : { ...live, __behaviourManifest: keepKnownPrompts(known, live.__behaviourManifest) };

/** The context fields a checkpoint leaves out, derived again from the live DAG. */
const liveFieldsOf = (dag: DagDef) => ({
  dag,
  edges: dag.edges,
  incomingByNode: computeIncomingByNode(dag),
  outgoingByNode: computeOutgoingByNode(dag),
  unconditionalAdj: computeUnconditionalAdj(dag),
  nodeById: new Map(dag.nodes.map((n) => [n.id, n])),
});

/**
 * Wrap a caller-supplied `JobLike` (typed against the persisted shape) so the
 * runner sees a full `DagMachineContext`: reads re-inject the live DAG-derived
 * fields, writes strip them and stamp the live DAG's identity. The stored stamp
 * is parsed here, since a caller's `JobLike` need not parse what it reads, and a
 * DAG the checkpoint cannot resume under is an error before anything runs.
 * `prompts` is what the run's nodes will read.
 */
export const wrapDagJobLike = (
  inner: JobLike<DagPhase, unknown, DagMachineContextPersisted>,
  dag: DagDef,
  runId: RunId,
  prompts: PromptAccess | null,
): Result<WrappedDagJobLike, FrameworkError> => {
  const stored = parseStampFields({ ...inner.data.context });
  if (!stored.ok) return err({ kind: "checkpoint-corrupt", runId, message: stored.error });
  const live = stampOf(dag, prompts);
  const checked = checkBehaviour(stored.value, live, runId);
  if (!checked.ok) return checked;
  const stamp = stampOver(stored.value.__behaviourManifest, live);
  const changes = [...(stored.value.__behaviourChanges ?? []), ...(checked.value.against === "manifest" ? checked.value.changes : [])];

  const liveFields = liveFieldsOf(dag);
  const reviewPrompts = reviewPromptsOf(dag);

  // Invalidated on `updateData`.
  let cachedData: KernelCheckpoint<DagPhase, DagMachineContext> | null = null;

  const job: JobLike<DagPhase, unknown, DagMachineContext> = {
    get data(): KernelCheckpoint<DagPhase, DagMachineContext> {
      if (cachedData !== null) return cachedData;
      const raw = inner.data;
      // Live DAG-derived values win over the persisted context.
      cachedData = {
        state: raw.state,
        transitions: raw.transitions,
        context: {
          ...raw.context,
          ...liveFields,
          // The stored entry stays for a gate the live DAG no longer has, which
          // a checkpoint held to its topology only may still reach.
          humanReviewPrompts: new Map([...raw.context.humanReviewPrompts, ...reviewPrompts]),
        },
      };
      return cachedData;
    },
    async updateData(d: KernelCheckpoint<DagPhase, DagMachineContext>): Promise<void> {
      cachedData = null;
      await inner.updateData({
        state: d.state,
        context: {
          ...stampContext(d.context, stamp),
          ...(changes.length > 0 ? { __behaviourChanges: changes } : {}),
        },
        transitions: d.transitions,
      });
    },
    updateProgress: (pct: number) => inner.updateProgress(pct),
    appendEvent: (event: DagEvent, dedupKey?: string) => inner.appendEvent(event, dedupKey),
  };

  return ok({ job, checked: checked.value });
};
