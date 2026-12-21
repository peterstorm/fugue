// emitFreshnessWitnessEvents — after a wave succeeds, emit witness events for
// reads and writes nodes. A write's conflict check runs before its witness is
// recorded, so it sees the state as of write time.
//
// Fail-closed (ADR-0025): a throwing extractor or an unavailable index aborts
// the wave; proceeding or synthesizing a conflict would allow undetectable stale
// writes. An abort is partial, so the progress made is returned as data.

import { match } from "ts-pattern";
import type { NodeId } from "../types/ids.js";
import type { Witness } from "../types/freshness.js";
import { stampWitness, writeEntryOf } from "../types/freshness.js";
import type { FrameworkError } from "../types/errors.js";
import { type Result, ok, err } from "../types/result.js";
import { bestEffortLog } from "./best-effort.js";
import { formatFrameworkError } from "../types/errors.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { buildNodeInput } from "../shared/build-input.js";
import { emit } from "./emit.js";
import type { PostWaveContext } from "./post-wave-context.js";
import { nodeErrorEmitter } from "./post-wave-context.js";

/**
 * `witnessed` is on both variants, so "aborted with unknown progress" is
 * unrepresentable and a retry re-attempts only what is outstanding.
 */
export type FreshnessEmissionOutcome =
  | { readonly kind: "complete"; readonly witnessed: ReadonlySet<NodeId> }
  | { readonly kind: "aborted"; readonly witnessed: ReadonlySet<NodeId>; readonly error: FrameworkError };

const crash = (nodeId: NodeId, retriability: "retriable" | "non-retriable", message: string): FrameworkError =>
  ({ kind: "node-crash", nodeId, retriability, message });

/** An abort's log line (prefixed on write) and the node-error display text, named so they cannot swap. */
type AbortReport = {
  readonly level: "warn" | "error";
  readonly log: string;
  readonly display: string;
  readonly error: FrameworkError;
};

export async function emitFreshnessWitnessEvents(
  ctx: PostWaveContext,
  newOutputs: ReadonlyMap<NodeId, unknown>,
  skippedNodeIds: ReadonlySet<NodeId>,
): Promise<FreshnessEmissionOutcome> {
  const { waveNodeIds, nodeMap, nodeCtx, machineCtx, dagId, nowFn, freshnessIndex, witnessAccumulator } = ctx;
  const stamp = (): Date => new Date(nowFn());
  const priorOutputs = machineCtx.outputs;
  const witnessed = new Set<NodeId>();
  const emitNodeError = nodeErrorEmitter(ctx);
  const abort = (nodeId: NodeId, { level, log, display, error }: AbortReport): Result<void, FrameworkError> => {
    bestEffortLog(level, `[emitFreshnessWitnessEvents] ${log}`);
    emitNodeError(nodeId, display, error);
    return err(error);
  };

  for (const nodeId of waveNodeIds) {
    // Only nodes that actually executed (and so performed I/O) owe witnesses.
    if (!newOutputs.has(nodeId) || skippedNodeIds.has(nodeId)) continue;
    const nodeDef = nodeMap.get(nodeId);
    if (!nodeDef) continue;

    const output = newOutputs.get(nodeId);
    const se = nodeDef.sideEffects;

    const branchResult = await match(se)
      .returnType<Promise<Result<void, FrameworkError>>>()
      .with({ kind: "reads" }, async (se) => {
        if (!se.extractWitness) return ok(undefined);
        try {
          // Stamp this node's resource so the witness can never name another.
          const capturedWitness: Witness = stampWitness(se.resource, se.extractWitness(output));
          emit(nodeCtx, {
            type: "witness-captured",
            runId: nodeCtx.runId,
            dagId,
            nodeId,
            witness: capturedWitness,
            capturedAtMs: nowFn(),
            timestamp: stamp(),
          });
          witnessAccumulator?.set(capturedWitness.resource, capturedWitness);
        } catch (e) {
          const msg = safeErrorMessage(e);
          return abort(nodeId, {
            level: "warn",
            log: `extractWitness failed for node '${nodeId}': ${msg}`,
            display: `extractWitness failed: ${msg}`,
            error: crash(nodeId, "non-retriable", `extractWitness threw: ${msg}`),
          });
        }
        return ok(undefined);
      })
      .with({ kind: "writes" }, async (se) => {
        // Neither extractor → the node opts out of freshness tracking.
        if (!se.extractConditionedOn && !se.extractNewWitness) return ok(undefined);
        // A lone extractor would silently disable tracking. validate-dag rejects
        // it too; this is defense-in-depth for hand-built DAGs.
        if (!se.extractConditionedOn || !se.extractNewWitness) {
          const message = `writes node '${nodeId}' declares only one of extractConditionedOn/extractNewWitness — both are required for freshness tracking`;
          return abort(nodeId, { level: "error", log: message, display: message, error: crash(nodeId, "non-retriable", message) });
        }

        const incoming = machineCtx.incomingByNode.get(nodeId) ?? { required: [], optional: [] };
        const inputResult = buildNodeInput(priorOutputs, incoming, nodeId);
        if (!inputResult.ok) {
          const message = `BUG: input reconstruction failed for writes node '${nodeId}': ${inputResult.error.kind === "node-crash" ? inputResult.error.message : "unknown"}`;
          bestEffortLog("error", `[emitFreshnessWitnessEvents] ${message}`);
          emitNodeError(nodeId, message, inputResult.error);
          return err(inputResult.error);
        }
        const nodeInput = inputResult.value;

        let conditionedOn: Witness;
        let newWitness: Witness;
        try {
          // conditionedOn keeps its own resource (a write may condition on a
          // different resource it read upstream). newWitness is the new version
          // of *this* node's resource, so the framework stamps it.
          conditionedOn = se.extractConditionedOn(nodeInput);
          newWitness = stampWitness(se.resource, se.extractNewWitness(output));
        } catch (e) {
          const msg = `extractConditionedOn/extractNewWitness failed for node '${nodeId}': ${safeErrorMessage(e)}`;
          return abort(nodeId, {
            level: "warn",
            log: msg,
            display: `freshness extractor failed: ${msg}`,
            error: crash(nodeId, "non-retriable", `freshness extractor threw: ${msg}`),
          });
        }

        // Ask the acknowledgement question directly: conflict lookup cannot
        // answer it once another write has become latest.
        const identity = {
          runId: nodeCtx.runId,
          nodeId,
          executionEpoch: machineCtx.freshnessExecutionEpoch,
          newWitness,
        };
        const acknowledgement = await freshnessIndex.hasRecordedWrite(identity);
        if (!acknowledgement.ok) {
          const msg = formatFrameworkError(acknowledgement.error);
          return abort(nodeId, {
            level: "error",
            log: `freshnessIndex.hasRecordedWrite failed for node '${nodeId}': ${msg}`,
            display: `freshness acknowledgement check failed: ${msg}`,
            error: crash(nodeId, "retriable", `freshness acknowledgement unavailable: ${msg}`),
          });
        }
        if (acknowledgement.value) return ok(undefined);

        // sinceMs 0: within a run every prior write is relevant, since topological
        // order captures the read witness before any later-wave write.
        const conflictResult = await freshnessIndex.findConflict(conditionedOn, 0);
        if (!conflictResult.ok) {
          const msg = formatFrameworkError(conflictResult.error);
          return abort(nodeId, {
            level: "error",
            log: `freshnessIndex.findConflict failed for node '${nodeId}', resource '${conditionedOn.resource}': ${msg}`,
            display: `freshness conflict check failed: ${msg}`,
            error: crash(nodeId, "retriable", `freshness check unavailable: ${msg}`),
          });
        }
        const conflict = conflictResult.value;
        if (conflict !== null) {
          emit(nodeCtx, {
            type: "freshness-violation",
            runId: nodeCtx.runId,
            dagId,
            nodeId,
            conditionedOnWitness: conditionedOn,
            conflictingWrite: writeEntryOf(conflict),
            detectedAtMs: nowFn(),
            timestamp: stamp(),
          });
        }

        const writeEvent = {
          type: "write-attempted" as const,
          runId: nodeCtx.runId,
          dagId,
          nodeId,
          executionEpoch: machineCtx.freshnessExecutionEpoch,
          conditionedOn,
          newWitness,
          succeededAtMs: nowFn(),
          timestamp: stamp(),
        };
        emit(nodeCtx, writeEvent);
        const writeResult = await freshnessIndex.recordWrite(writeEvent);
        if (!writeResult.ok) {
          const msg = formatFrameworkError(writeResult.error);
          return abort(nodeId, {
            level: "error",
            log: `freshnessIndex.recordWrite failed for node '${nodeId}': ${msg}`,
            display: `freshness recordWrite failed: ${msg}`,
            error: crash(nodeId, "retriable", `freshness recordWrite failed: ${msg}`),
          });
        }
        return ok(undefined);
      })
      .with(
        { kind: "none" },
        { kind: "external-call" },
        async () => ok(undefined),
      )
      .exhaustive();

    if (!branchResult.ok) return { kind: "aborted", witnessed, error: branchResult.error };
    // Recorded only after the whole branch succeeded: a mid-branch abort still owes bookkeeping.
    witnessed.add(nodeId);
  }
  return { kind: "complete", witnessed };
}
