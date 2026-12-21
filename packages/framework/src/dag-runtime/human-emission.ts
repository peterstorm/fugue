// emitHumanIntervention — translates a `HumanAction` into the detailed
// `HumanInterventionEvent`. Fail-closed: a throwing confidence extractor or a
// missing `nodeDef` returns `Err`, which the executor turns into `node-failed`.

import { match } from "ts-pattern";
import type { NodeContext } from "../types/node.js";
import type { DagDef } from "../types/dag.js";
import type { NodeId, DagId } from "../types/ids.js";
import type { HumanAction } from "./types.js";
import type { HumanActionDetailed } from "../types/events.js";
import type { Confidence } from "../types/confidence.js";
import type { SideEffectKind } from "../types/side-effects.js";
import type { Witness } from "../types/freshness.js";
import type { FrameworkError } from "../types/errors.js";
import { type Result, ok, err } from "../types/result.js";
import { computeJsonPatch } from "../shared/json-patch.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { bestEffort, bestEffortLog } from "./best-effort.js";
import { emit } from "./emit.js";

export const emitHumanIntervention = (
  phase: { nodeId: NodeId; output: unknown },
  action: HumanAction,
  nodeMap: ReadonlyMap<NodeId, DagDef["nodes"][number]>,
  nodeCtx: NodeContext,
  dagId: DagId,
  nowFn: () => number,
  awaitStartMs: number,
  capturedWitnesses: readonly Witness[],
): Result<void, FrameworkError> => {
  const stamp = (): Date => new Date(nowFn());

  /**
   * The one way this module fails. Reporting is fenced because `stamp()` runs
   * `nowFn()` as an argument: a hostile clock throws before `emit` is entered,
   * and the typed `Err` must stay authoritative.
   */
  const crashAndFail = (
    msg: string,
    sideEffects?: DagDef["nodes"][number]["sideEffects"],
  ): Result<void, FrameworkError> => {
    const fwError: FrameworkError = {
      kind: "node-crash",
      nodeId: phase.nodeId,
      retriability: "non-retriable",
      message: msg,
    };
    bestEffortLog("error", `[emitHumanIntervention] ${msg}`);
    bestEffort("emitHumanIntervention", "node-error emission", () =>
      emit(nodeCtx, {
        type: "node-error",
        runId: nodeCtx.runId,
        dagId,
        nodeId: phase.nodeId,
        ...(sideEffects !== undefined ? { sideEffects } : {}),
        timestamp: stamp(),
        error: msg,
        frameworkError: fwError,
      }));
    return err(fwError);
  };

  const nodeDef = nodeMap.get(phase.nodeId);
  if (!nodeDef) {
    return crashAndFail(
      `internal: node '${phase.nodeId}' missing from nodeMap during human-intervention emit`,
    );
  }

  const detailed: HumanActionDetailed = match(action)
    .with({ kind: "approve" }, () => ({ kind: "approve" as const }))
    .with({ kind: "approve-with-edit" }, (a) => ({
      kind: "approve-with-edit" as const,
      originalOutput: phase.output,
      replacedOutput: a.newOutput,
      diff: computeJsonPatch(phase.output, a.newOutput),
    }))
    .with({ kind: "reject" }, (a) => ({ kind: "reject" as const, reason: a.reason }))
    .with({ kind: "reroute" }, (a) => ({
      kind: "reroute" as const,
      targetNodeId: a.targetNodeId,
      ...(a.reason !== undefined ? { reason: a.reason } : {}),
    }))
    .exhaustive();

  let nodeConfidence: Confidence | null = null;
  if (nodeDef.confidence.mode === "value") {
    try {
      nodeConfidence = nodeDef.confidence.extract(phase.output);
    } catch (e) {
      return crashAndFail(
        `confidence.extract failed for node '${phase.nodeId}': ${safeErrorMessage(e)}`,
        nodeDef.sideEffects,
      );
    }
  }

  const nodeSideEffects: SideEffectKind = nodeDef.sideEffects.kind;

  // Fenced like `crashAndFail`: `ok(undefined)` stays authoritative even when
  // the event describing it cannot be built.
  bestEffort("emitHumanIntervention", "human-intervention emission", () =>
    emit(nodeCtx, {
      type: "human-intervention",
      runId: nodeCtx.runId,
      dagId,
      nodeId: phase.nodeId,
      action: detailed,
      actor: action.actor ?? "unknown",
      elapsedMsSinceAwait: nowFn() - awaitStartMs,
      context: {
        nodeConfidence,
        nodeSideEffects,
        priorWitnesses: [...capturedWitnesses],
      },
      timestamp: stamp(),
    }));
  return ok(undefined);
};
