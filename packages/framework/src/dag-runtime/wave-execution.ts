// wave-execution.ts — deep module for DAG wave dispatch.
//
// Single entry point: `executeWave(waveIndex, machineCtx, config)`.
// Owns the full lifecycle from "dispatch all wave nodes" through
// "emit freshness witnesses and routing decisions" to "produce a
// wave-done, node-parked or node-failed DagEvent".
//
// Callers (buildDagExecutor) pattern-match on DagPhase and call this
// for `running`, `retrying` and `parked` states. Everything else (human hooks,
// sleep/jitter) stays in the executor.
//
// Requirement → ADR cross-reference:
//   FR-005  → ADR-0003 (event sourcing, checkpoint after every wave)
//   FR-021  → ADR-0021 (single-path runtime, wave-based execution)
//   FR-025  → ADR-0025 (freshness witness emission post-wave, fail-closed)
//   FR-029  → ADR-0029 (routing decisions pre-computed by executor, carried on wave-done)

import type { DagDef } from "../types/dag.js";
import type { ValidatedNodeContext } from "../types/node.js";
import type { ExecutionScope } from "./execution-scope.js";
import type { MintingAuthority } from "../types/capability-broker.js";
import { messageOf, asNodeFrameworkError, retriabilityOf, type FrameworkError } from "../types/errors.js";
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
import { safeErrorMessage } from "../types/safe-error.js";

/** Sentinel for wave-level invariant violations. */
const WAVE_NODE_ID: NodeId = nodeId("__wave__");

/**
 * THE one "which of this wave's outputs are new" computation, shared by every
 * failure branch that must carry succeeded siblings forward so a retry does not
 * re-execute their side effects.
 */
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
 * The caller's park predicate (AD-13), as the executor consults it: the erased
 * yes/no form of `DagRunOpts.parkOn` (a `ParkOn<P>` type guard). The re-check in
 * `run-dag-stateful.ts` at the outcome boundary is the sole point that narrows
 * `parked.error` to `P`; a guard that no longer holds there becomes
 * `unexpectedNonTerminal`. Nothing upstream may treat `parked.error` as `P`.
 */
export type ParkPredicate = (error: FrameworkError) => boolean;

interface WaveFailure {
  readonly nodeId: NodeId;
  readonly error: FrameworkError;
}

/** How the run's park predicate classified one failure of the wave. */
type ParkClassification =
  | { readonly kind: "parkable"; readonly failure: WaveFailure }
  | { readonly kind: "hard"; readonly failure: WaveFailure };

/**
 * Classify one failure. Total: the predicate is caller code, and a throw from
 * it is a defect in the caller's classification, so — like a throwing
 * `confidence.extract` in routing — it becomes a non-retriable `node-crash` at
 * the failed node (naming the guard's throw and the failure it was
 * classifying), never a rejection of `executeWave` and never a park. No
 * `node-error` is emitted: the node already reported its own failure, and the
 * contract is one `node-error` per failing node.
 */
const classifyFailure = (failure: WaveFailure, parkOn: ParkPredicate | undefined): ParkClassification => {
  const { nodeId, error } = failure;
  if (parkOn === undefined || retriabilityOf(error) !== "non-retriable") return { kind: "hard", failure };
  try {
    return { kind: parkOn(error) ? "parkable" : "hard", failure };
  } catch (thrown) {
    const crash: FrameworkError = {
      kind: "node-crash",
      nodeId,
      retriability: "non-retriable",
      message: `parkOn threw while classifying the ${error.kind} failure of node '${nodeId}' ` +
        `(${messageOf(error)}): ${safeErrorMessage(thrown)}`,
    };
    return { kind: "hard", failure: { nodeId, error: crash } };
  }
};

/**
 * The first non-parkable failure in wave order, as `classifyFailure` makes it,
 * or `undefined` when every failure is parkable. Stops at the first hard
 * failure: the predicate is not consulted for the failures after it.
 */
const firstHardFailure = (
  failures: readonly WaveFailure[],
  parkOn: ParkPredicate | undefined,
): WaveFailure | undefined => {
  for (const failure of failures) {
    const classified = classifyFailure(failure, parkOn);
    if (classified.kind === "hard") return classified.failure;
  }
  return undefined;
};

/**
 * THE one consultation of the run's park predicate (AD-13, ADR 0096).
 *
 * A failure is parkable only when it is non-retriable AND the predicate holds:
 * a retriable failure goes through the retry machinery and the predicate never
 * sees it. The wave parks only when EVERY failure is parkable, at the first in
 * wave order; otherwise it is `node-failed` with the first NON-parkable failure
 * in wave order, so `parked` never holds a hard failure a resume would retry.
 * A predicate that throws makes that failure hard (see `classifyFailure`).
 * Without a predicate nothing is parkable and the first failure is primary,
 * exactly as before the seam. Every other failure is co-failed, in wave order.
 */
const waveFailureEvent = (
  failures: readonly [WaveFailure, ...WaveFailure[]],
  partialOutputs: ReadonlyMap<NodeId, unknown>,
  parkOn: ParkPredicate | undefined,
): DagEvent => {
  const hard = firstHardFailure(failures, parkOn);
  const primary = hard ?? failures[0];
  // A wave names each node once, so the node id identifies the primary even
  // when `classifyFailure` replaced its error.
  const coFailedNodeIds = failures.map((failure) => failure.nodeId).filter((id) => id !== primary.nodeId);
  const failed = {
    nodeId: primary.nodeId,
    error: primary.error,
    partialOutputs: sizedOrUndefined(partialOutputs),
    coFailedNodeIds: coFailedNodeIds.length > 0 ? coFailedNodeIds : undefined,
  };
  return hard === undefined ? { type: "node-parked", ...failed } : { type: "node-failed", ...failed };
};

// ---------------------------------------------------------------------------
// WaveConfig — configuration object for executeWave
// ---------------------------------------------------------------------------

export interface WaveConfig {
  readonly dag: DagDef;
  readonly nodeMap: Map<NodeId, DagDef["nodes"][number]>;
  readonly executionScope: ExecutionScope;
  readonly nodeCtx: ValidatedNodeContext;
  readonly resumeCheckpoint?: Map<string, unknown>;
  readonly nowFn: () => number;
  readonly freshnessIndex: FreshnessIndex;
  /** Per-invocation minting authority (broker + origin) — resolves each node's `requires` at dispatch. */
  readonly minting?: MintingAuthority;
  /** The run's park predicate (AD-13); absent ⇒ nothing parks. */
  readonly parkOn?: ParkPredicate;
}

import { nodeErrorEmitter, type PostWaveContext } from "./post-wave-context.js";

interface WaveResult {
  readonly event: DagEvent;
  readonly outcomes: readonly NodeSpanOutcome[];
}

// ---------------------------------------------------------------------------
// executeWave — run all nodes in a wave concurrently; return wave-done, node-parked or node-failed
// ---------------------------------------------------------------------------

/**
 * Execute all active nodes in a wave concurrently, then:
 * 1. Collect outputs and detect failures
 * 2. Emit freshness witness events for reads/writes nodes
 * 3. Compute routing decisions for conditional out-edges
 * 4. Return wave-done (success), node-parked (every failure satisfied the run's
 *    park predicate, AD-13) or node-failed (the first non-parkable failure in
 *    WAVE ORDER — nodes run concurrently under Promise.all, so "first" is the
 *    earliest position in the wave array, not the earliest to fail in
 *    wall-clock time); see `waveFailureEvent`
 *
 * Returns both the event AND the per-node outcomes so the caller can fold
 * them into run-level meta without a callback.
 */
export const executeWave = async (
  waveIndex: number,
  machineCtx: DagMachineContext,
  config: WaveConfig,
): Promise<WaveResult> => {
  const { dag, nodeMap, nodeCtx, nowFn, freshnessIndex } = config;

  // An out-of-bounds waveIndex is an invariant violation.
  if (waveIndex < 0 || waveIndex >= machineCtx.waves.length) {
    return outOfBoundsWave(waveIndex, machineCtx.waves.length);
  }

  const allWaveNodeIds = machineCtx.waves[waveIndex] ?? [];
  const waveNodeIds = allWaveNodeIds.filter((id) => machineCtx.activeNodeIds.has(id));

  // Run all wave nodes concurrently
  const dispatch = waveDispatchOf(config, machineCtx);
  const settled = await Promise.all(waveNodeIds.map((nodeId) => dispatchWaveNode(dispatch, nodeId)));

  const outcomes = settled.map((s) => s.outcome);
  const { newOutputs, failures } = partitionSettled(settled);

  const [firstFailure, ...laterFailures] = failures;
  if (firstFailure !== undefined) {
    // Deliberately NO co-failure re-emission: the contract is one `node-error`
    // per failing node, emitted by the site that produced the error (including
    // `node-not-found` in `missingNode` and input assembly in `runNodeShared`).
    // Re-emitting here would make every observer keyed on `node-error`
    // double-count a co-failed sibling. `dag-concurrent-wave-failure.test.ts`
    // pins the exact per-node counts.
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
    // Durable resource→latest-witness projection. Freshness emission mutates
    // this invocation-local copy; the resulting event moves it into the pure
    // transition. `postWaveCtx` is its one owner.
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

/** One wave node's settled dispatch. */
interface SettledNode {
  readonly nodeId: NodeId;
  readonly result: Result<unknown, FrameworkError>;
  readonly outcome: NodeSpanOutcome;
}

/**
 * What every node of one wave is dispatched against. Prior-wave outputs are
 * read from `machineCtx.outputs`, which is immutable for the wave: concurrent
 * nodes cannot observe each other's results mid-execution.
 */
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
    /**
     * THE `node-error` emission for the two failures `executeWave` itself
     * produces — a wave naming an undefined node, and a thrown node defect its
     * safety net catches. Everything else that can fail reports from inside
     * `runNodeShared`. Reuses the shared node-error emission in
     * `post-wave-context.ts` so every gate emits one event shape.
     */
    emitWaveNodeError: nodeErrorEmitter({ nodeCtx, nodeMap, dagId: dag.id, nowFn }),
  };
};

/** Dispatch one wave node. Total: a thrown node defect settles as an `Err`. */
const dispatchWaveNode = async (dispatch: WaveDispatch, nodeId: NodeId): Promise<SettledNode> => {
  try {
    // Skip nodes already successfully completed in this wave
    if (dispatch.machineCtx.outputs.has(nodeId)) return carriedNode(dispatch, nodeId);

    const node = dispatch.config.nodeMap.get(nodeId);
    if (!node) return missingNode(dispatch, nodeId);

    return await runWaveNode(dispatch, nodeId, node);
  } catch (caught) {
    const frameworkError = asNodeFrameworkError(caught, nodeId);
    // THE safety net for a thrown node defect, so it must itself be total.
    // The emitter reads the clock as an ARGUMENT inside its own
    // `bestEffort`: unfenced, a hostile clock would throw again HERE,
    // escape this function and reject the `Promise.all` in `executeWave` —
    // `executeWave` would reject instead of returning a `WaveResult`,
    // discarding every already-completed sibling's output and re-running
    // its side effects on the retry.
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
  // Fenced: `new Date(nowFn())` runs as an ARGUMENT, so a hostile clock
  // throws before `emit`/`dispatchEvent` is entered. The carried output
  // below is the authoritative outcome and must survive that (see
  // `best-effort.ts` — a diagnostic never replaces a modeled result).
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
  // A wave naming a node the DAG does not define is an invariant
  // violation (stale or corrupted persisted `DagMachineContext`) — the
  // LAST failure a post-mortem should have to infer from an absence.
  // Fenced like every sibling emission: the typed `Err` below is the
  // authoritative outcome and a hostile clock must not replace it.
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
): Readonly<{ newOutputs: Map<NodeId, unknown>; failures: readonly WaveFailure[] }> => {
  const newOutputs = new Map<NodeId, unknown>();
  const failures: WaveFailure[] = [];
  for (const { nodeId, result } of settled) {
    if (result.ok) {
      newOutputs.set(nodeId, result.value);
    } else {
      failures.push({ nodeId, error: result.error });
    }
  }
  return { newOutputs, failures };
};

/** A post-wave context that owns the wave's witness accumulator. */
type WitnessingPostWaveContext = PostWaveContext & { readonly witnessAccumulator: Map<string, Witness> };

/**
 * The post-dispatch pipeline of a wave whose every node succeeded: freshness
 * witness emission (Phase 3), then routing decisions. The witnesses the
 * resulting event carries are read from `postWaveCtx.witnessAccumulator`, the
 * same map freshness emission fills — one name for one mutable value.
 */
const postWaveEvent = async (
  waveIndex: number,
  postWaveCtx: WitnessingPostWaveContext,
  newOutputs: Map<NodeId, unknown>,
): Promise<DagEvent> => {
  const { machineCtx, waveNodeIds, witnessAccumulator: priorWitnesses } = postWaveCtx;
  // A node is owed NO witness emission only when this executor has proof that
  // its bookkeeping completed. A node-output checkpoint proves only that the
  // node result was persisted: `runNodeShared` writes it BEFORE this post-wave
  // step, so a crash in that window must resume the owed freshness work.
  // Deliberately NOT `priorOutputs.has(id)` either: a node carried across a wave
  // retry has an output but may still owe its witness (ADR-0025).
  const skippedNodeIds = new Set<NodeId>(machineCtx.freshnessCompletedNodeIds);
  const freshness = await emitFreshnessWitnessEvents(
    postWaveCtx, newOutputs, skippedNodeIds,
  );
  // Record progress BEFORE branching: an abort's completed prefix must survive
  // into the retry on exactly the same terms as a completed wave's. The set is
  // carried as event data and folded by the pure transition; no executor-local
  // mutation owns durable authority.
  const freshnessCompletedNodeIds = new Set(machineCtx.freshnessCompletedNodeIds);
  for (const id of freshness.witnessed) freshnessCompletedNodeIds.add(id);
  if (freshness.kind === "aborted") {
    const { error } = freshness;
    return {
      type: "node-failed",
      nodeId: error.kind === "node-crash" ? error.nodeId : (waveNodeIds[0] ?? EXECUTOR_NODE_ID),
      error,
      // Same carry as the in-dispatch failure path: every node in this wave
      // already ran its side effect successfully, so a retry must not
      // re-execute them. Freshness bookkeeping is what the retry re-attempts,
      // and the durable completion set tells it which nodes still owe it.
      partialOutputs: sizedOrUndefined(carriedOutputs(newOutputs, machineCtx.outputs)),
      priorWitnesses,
      freshnessCompletedNodeIds,
    };
  }
  return routedEvent(waveIndex, postWaveCtx, newOutputs, { priorWitnesses, freshnessCompletedNodeIds });
};

/** Routing decisions for a freshness-complete wave, then `wave-done`. */
const routedEvent = (
  waveIndex: number,
  postWaveCtx: PostWaveContext,
  newOutputs: Map<NodeId, unknown>,
  carried: Readonly<{ priorWitnesses: Map<string, Witness>; freshnessCompletedNodeIds: Set<NodeId> }>,
): DagEvent => {
  const routing = emitRoutingDecisions(
    postWaveCtx, newOutputs,
  );
  if (routing.earlyFailure) {
    return { ...routing.earlyFailure, ...carried };
  }
  return {
    type: "wave-done",
    wave: waveIndex,
    outputs: newOutputs,
    routingDecisions: routing.decisions,
    confidenceValues: routing.confidenceValues.size > 0 ? routing.confidenceValues : undefined,
    ...carried,
  };
};
