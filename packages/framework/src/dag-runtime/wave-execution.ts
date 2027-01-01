// wave-execution.ts — DAG wave dispatch. `executeWave` owns dispatching every
// wave node, freshness witness emission and routing decisions, producing a
// wave-done, node-parked or node-failed DagEvent. Human hooks and sleep/jitter
// stay in the executor.
//
// FR-005 → ADR-0003 (checkpoint after every wave); FR-021 → ADR-0021 (wave-based
// runtime); FR-025 → ADR-0025 (post-wave witness emission, fail-closed);
// FR-029 → ADR-0029 (routing decisions carried on wave-done).

import type { DagDef } from "../types/dag.js";
import type { ValidatedNodeContext } from "../types/node.js";
import type { ExecutionScope } from "./execution-scope.js";
import type { MintingAuthority } from "../types/capability-broker.js";
import { match } from "ts-pattern";
import { messageOf, asNodeFrameworkError, type FrameworkError } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import { nodeId } from "../types/ids.js";
import { type Result, ok, err } from "../types/result.js";
import type { DagMachineContext, DagEvent } from "./types.js";
import { EXECUTOR_NODE_ID } from "./types.js";
import { runNodeShared } from "./run-node.js";
import { type NodeSpanOutcome, EMPTY_OUTCOME } from "./node-span.js";
import { emit } from "./emit.js";
import { bestEffort, bestEffortLog } from "./best-effort.js";
import { emitRoutingDecisions } from "./route-emission.js";
import { type FreshnessIndex } from "./freshness-check.js";
import { emitFreshnessWitnessEvents } from "./freshness-emission.js";
import type { Witness } from "../types/witness.js";
import { waveFailureVerdict, type NodeFailure, type ParkOn } from "./park-verdict.js";
import { nodeErrorEmitter, type PostWaveContext } from "./post-wave-context.js";

/** Sentinel for wave-level invariant violations. */
const WAVE_NODE_ID: NodeId = nodeId("__wave__");

/** This wave's new outputs, carried forward on failure so a retry does not re-run their side effects. */
const carriedOutputs = (
  newOutputs: ReadonlyMap<NodeId, unknown>,
  alreadyInContext: ReadonlyMap<NodeId, unknown>,
): ReadonlyMap<NodeId, unknown> => {
  const carried = new Map<NodeId, unknown>();
  for (const [id, val] of newOutputs) {
    if (!alreadyInContext.has(id)) carried.set(id, val);
  }
  return carried;
};

/** `node-failed.partialOutputs` is absent, never empty — one encoding of "none". */
const sizedOrUndefined = (
  outputs: ReadonlyMap<NodeId, unknown>,
): ReadonlyMap<NodeId, unknown> | undefined => (outputs.size > 0 ? outputs : undefined);

/**
 * The failed wave's event, `node-parked` or `node-failed` per `waveFailureVerdict`
 * (AD-13). A failure the predicate threw on becomes a `node-crash` with no extra
 * `node-error`: the contract is one `node-error` per failing node.
 */
const waveFailureEvent = (
  failures: readonly [NodeFailure, ...NodeFailure[]],
  partialOutputs: ReadonlyMap<NodeId, unknown>,
  parkOn: ParkOn<FrameworkError> | undefined,
): DagEvent => {
  const verdict = waveFailureVerdict(failures, parkOn);
  const siblings = {
    partialOutputs: sizedOrUndefined(partialOutputs),
    coFailedNodeIds: verdict.coFailedNodeIds.length > 0 ? verdict.coFailedNodeIds : undefined,
  };
  const coFailedFailures = failures.filter(({ nodeId }) => nodeId !== verdict.primary.nodeId);
  return match(verdict)
    .returnType<DagEvent>()
    .with({ kind: "park" }, ({ primary }) => ({ type: "node-parked", ...primary, ...siblings }))
    .with({ kind: "fail" }, ({ primary }) => ({
      type: "node-failed",
      ...primary,
      ...siblings,
      ...(coFailedFailures.length > 0 ? { coFailedFailures } : {}),
    }))
    .exhaustive();
};

export interface WaveConfig {
  readonly dag: DagDef;
  readonly nodeMap: Map<NodeId, DagDef["nodes"][number]>;
  readonly executionScope: ExecutionScope;
  readonly nodeCtx: ValidatedNodeContext;
  readonly resumeCheckpoint?: Map<string, unknown> | undefined;
  readonly nowFn: () => number;
  readonly freshnessIndex: FreshnessIndex;
  readonly minting?: MintingAuthority | undefined;
  /**
   * The park predicate (AD-13) in its `FrameworkError` form: the wave needs only
   * the verdict; the parked terminal re-narrows to the caller's `P`. Absent ⇒ nothing parks.
   */
  readonly parkOn?: ParkOn<FrameworkError> | undefined;
}

interface WaveResult {
  readonly event: DagEvent;
  readonly outcomes: readonly NodeSpanOutcome[];
}

/**
 * Execute all active nodes in a wave concurrently, then emit freshness witnesses
 * and routing decisions. "First" failure means first in wave order, not wall-clock
 * time. Returns the per-node outcomes too, for the caller's run-level meta.
 */
export const executeWave = async (
  waveIndex: number,
  machineCtx: DagMachineContext,
  config: WaveConfig,
): Promise<WaveResult> => {
  const { dag, nodeMap, nodeCtx, nowFn, freshnessIndex } = config;

  if (waveIndex < 0 || waveIndex >= machineCtx.waves.length) {
    return outOfBoundsWave(waveIndex, machineCtx.waves.length);
  }

  const allWaveNodeIds = machineCtx.waves[waveIndex] ?? [];
  const waveNodeIds = allWaveNodeIds.filter((id) => machineCtx.activeNodeIds.has(id));

  const dispatch = waveDispatchOf(config, machineCtx);
  const settled = await Promise.all(waveNodeIds.map((nodeId) => dispatchWaveNode(dispatch, nodeId)));

  const outcomes = settled.map((s) => s.outcome);
  const { newOutputs, failures } = partitionSettled(settled);

  const [firstFailure, ...laterFailures] = failures;
  if (firstFailure !== undefined) {
    // No co-failure re-emission: one `node-error` per failing node, emitted where
    // the error arose (pinned by dag-concurrent-wave-failure.test.ts).
    return {
      event: waveFailureEvent(
        [firstFailure, ...laterFailures],
        carriedOutputs(newOutputs, machineCtx.outputs),
        config.parkOn,
      ),
      outcomes,
    };
  }

  const postWaveCtx: WitnessingPostWaveContext = {
    waveNodeIds, nodeMap, nodeCtx, machineCtx,
    dagId: dag.id, nowFn, freshnessIndex,
    // Invocation-local copy freshness emission mutates; the event moves it into the transition.
    witnessAccumulator: new Map(machineCtx.priorWitnesses),
  };
  return { event: await postWaveEvent(waveIndex, postWaveCtx, newOutputs), outcomes };
};

/** An out-of-bounds wave index: an invariant violation, logged and failed non-retriably. */
const outOfBoundsWave = (waveIndex: number, waveCount: number): WaveResult => {
  const message = `out-of-bounds waveIndex: ${waveIndex} (have ${waveCount} waves)`;
  bestEffortLog("error", `[executeWave] ${message}`);
  return {
    event: {
      type: "node-failed",
      nodeId: WAVE_NODE_ID,
      error: { kind: "node-crash", nodeId: WAVE_NODE_ID, message, retriability: "non-retriable" },
    },
    outcomes: [],
  };
};

interface SettledNode {
  readonly nodeId: NodeId;
  readonly result: Result<unknown, FrameworkError>;
  readonly outcome: NodeSpanOutcome;
}

/** Prior-wave outputs come from the immutable `machineCtx.outputs`, so concurrent nodes cannot observe each other. */
interface WaveDispatch {
  readonly config: WaveConfig;
  readonly machineCtx: DagMachineContext;
  readonly emitWaveNodeError: ReturnType<typeof nodeErrorEmitter>;
}

const waveDispatchOf = (config: WaveConfig, machineCtx: DagMachineContext): WaveDispatch => {
  const { dag, nodeMap, nodeCtx, nowFn } = config;
  return {
    config,
    machineCtx,
    // For the two failures executeWave itself produces (missing node, thrown defect);
    // everything else reports from inside `runNodeShared`.
    emitWaveNodeError: nodeErrorEmitter({ nodeCtx, nodeMap, dagId: dag.id, nowFn }),
  };
};

/** Dispatch one wave node. Total: a thrown node defect settles as an `Err`. */
const dispatchWaveNode = async (dispatch: WaveDispatch, nodeId: NodeId): Promise<SettledNode> => {
  try {
    if (dispatch.machineCtx.outputs.has(nodeId)) return carriedNode(dispatch, nodeId);

    const node = dispatch.config.nodeMap.get(nodeId);
    if (!node) return missingNode(dispatch, nodeId);

    return await runWaveNode(dispatch, nodeId, node);
  } catch (caught) {
    const frameworkError = asNodeFrameworkError(caught, nodeId);
    // The safety net must be total: the emitter fences the clock read, or a
    // hostile clock would reject the Promise.all and discard completed siblings.
    dispatch.emitWaveNodeError(nodeId, messageOf(frameworkError), frameworkError);
    return {
      nodeId,
      result: err(frameworkError) as Result<unknown, FrameworkError>,
      outcome: EMPTY_OUTCOME,
    };
  }
};

/** A node an earlier attempt of this wave completed: its carried output, not a re-run. */
const carriedNode = (dispatch: WaveDispatch, nodeId: NodeId): SettledNode => {
  const { nodeCtx, dag, nowFn } = dispatch.config;
  // Fenced: a hostile clock must not replace the carried output (best-effort.ts).
  bestEffort("executeWave", "node-skipped emission", () =>
    emit(nodeCtx, {
      type: "node-skipped",
      runId: nodeCtx.runId,
      dagId: dag.id,
      nodeId,
      timestamp: new Date(nowFn()),
      reason: "already-completed",
    }),
  );
  return {
    nodeId,
    result: ok(dispatch.machineCtx.outputs.get(nodeId)) as Result<unknown, FrameworkError>,
    outcome: EMPTY_OUTCOME,
  };
};

/** A wave naming a node the DAG does not define. */
const missingNode = (dispatch: WaveDispatch, nodeId: NodeId): SettledNode => {
  const notFound: FrameworkError = {
    kind: "node-crash",
    nodeId,
    message: `node-not-found: ${nodeId}`,
    retriability: "non-retriable",
  };
  // Invariant violation (stale or corrupted persisted context): report it, never infer it from an absence.
  dispatch.emitWaveNodeError(nodeId, messageOf(notFound), notFound);
  return {
    nodeId,
    result: err(notFound) as Result<unknown, FrameworkError>,
    outcome: EMPTY_OUTCOME,
  };
};

/** Run one wave node through the shared node runner. */
const runWaveNode = async (
  dispatch: WaveDispatch,
  nodeId: NodeId,
  node: DagDef["nodes"][number],
): Promise<SettledNode> => {
  const { config, machineCtx } = dispatch;
  const { nodeCtx, dag, resumeCheckpoint, nowFn, minting } = config;
  const incoming = machineCtx.incomingByNode.get(nodeId) ?? { required: [], optional: [] };
  const { result, outcome } = await runNodeShared(
    node,
    nodeCtx,
    dag.id,
    machineCtx.outputs,
    incoming,
    { scope: config.executionScope, executionEpoch: machineCtx.freshnessExecutionEpoch },
    { checkpoint: resumeCheckpoint, now: nowFn, minting },
  );
  return { nodeId, result, outcome };
};

/** The wave's new outputs and its failures, both in wave order. */
const partitionSettled = (
  settled: readonly SettledNode[],
): Readonly<{ newOutputs: Map<NodeId, unknown>; failures: readonly NodeFailure[] }> => {
  const newOutputs = new Map<NodeId, unknown>();
  const failures: NodeFailure[] = [];
  for (const { nodeId, result } of settled) {
    if (result.ok) {
      newOutputs.set(nodeId, result.value);
    } else {
      failures.push({ nodeId, error: result.error });
    }
  }
  return { newOutputs, failures };
};

type WitnessingPostWaveContext = PostWaveContext & { readonly witnessAccumulator: Map<string, Witness> };

/** A fully succeeded wave: freshness witness emission, then routing decisions. */
const postWaveEvent = async (
  waveIndex: number,
  postWaveCtx: WitnessingPostWaveContext,
  newOutputs: Map<NodeId, unknown>,
): Promise<DagEvent> => {
  const { machineCtx, waveNodeIds, witnessAccumulator } = postWaveCtx;
  // Skip only nodes with proof their bookkeeping completed. An output checkpoint
  // is written before this step, so a carried output may still owe its witness (ADR-0025).
  const skippedNodeIds = new Set<NodeId>(machineCtx.freshnessCompletedNodeIds);
  const freshness = await emitFreshnessWitnessEvents(postWaveCtx, newOutputs, skippedNodeIds);
  // Record progress before branching: an abort's completed prefix must survive into the retry.
  const freshnessCompletedNodeIds = new Set(machineCtx.freshnessCompletedNodeIds);
  for (const id of freshness.witnessed) freshnessCompletedNodeIds.add(id);
  if (freshness.kind === "aborted") {
    const { error } = freshness;
    return {
      type: "node-failed",
      nodeId: error.kind === "node-crash" ? error.nodeId : (waveNodeIds[0] ?? EXECUTOR_NODE_ID),
      error,
      // Every node already ran its side effect; the retry re-attempts only freshness bookkeeping.
      partialOutputs: sizedOrUndefined(carriedOutputs(newOutputs, machineCtx.outputs)),
      priorWitnesses: witnessAccumulator,
      freshnessCompletedNodeIds,
    };
  }
  return routedEvent(waveIndex, postWaveCtx, newOutputs, freshnessCompletedNodeIds);
};

/** Routing decisions for a freshness-complete wave, then `wave-done`. */
const routedEvent = (
  waveIndex: number,
  postWaveCtx: WitnessingPostWaveContext,
  newOutputs: Map<NodeId, unknown>,
  freshnessCompletedNodeIds: Set<NodeId>,
): DagEvent => {
  const carried = { priorWitnesses: postWaveCtx.witnessAccumulator, freshnessCompletedNodeIds };
  const routing = emitRoutingDecisions(postWaveCtx, newOutputs);
  if (routing.earlyFailure) return { ...routing.earlyFailure, ...carried };
  return {
    type: "wave-done",
    wave: waveIndex,
    outputs: newOutputs,
    routingDecisions: routing.decisions,
    confidenceValues: routing.confidenceValues.size > 0 ? routing.confidenceValues : undefined,
    ...carried,
  };
};
