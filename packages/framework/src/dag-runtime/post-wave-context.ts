/**
 * The per-wave context the post-dispatch pipeline consumes. A leaf module that
 * imports no pipeline step, so `wave-execution.ts` and the emission steps it
 * calls cannot form an import cycle.
 */
import type { DagMachineContext } from "./types.js";
import type { DagId, NodeId } from "../types/ids.js";
import type { FrameworkError } from "../types/errors.js";
import type { NodeContext, ValidatedNodeContext } from "../types/node.js";
import type { DagDef } from "../types/dag.js";
import type { FreshnessIndex } from "../types/freshness.js";
import type { Witness } from "../types/witness.js";
import { emit } from "./emit.js";
import { bestEffort } from "./best-effort.js";

export interface PostWaveContext {
  readonly waveNodeIds: readonly NodeId[];
  readonly nodeMap: ReadonlyMap<NodeId, DagDef["nodes"][number]>;
  readonly nodeCtx: ValidatedNodeContext;
  readonly machineCtx: DagMachineContext;
  readonly dagId: DagId;
  readonly nowFn: () => number;
  readonly freshnessIndex: FreshnessIndex;
  readonly witnessAccumulator?: Map<string, Witness> | undefined;
}

/** Exactly what a `node-error` emission needs, so callers outside the post-wave pipeline share the emitter. */
export interface NodeErrorContext {
  readonly nodeCtx: NodeContext;
  readonly nodeMap: ReadonlyMap<NodeId, DagDef["nodes"][number]>;
  readonly dagId: DagId;
  readonly nowFn: () => number;
}

/**
 * The one node-error emission. Fenced with `bestEffort`: `new Date(nowFn())` is
 * evaluated as an argument, so a hostile clock throws before `emit` is entered,
 * and every caller's typed error must stay the authoritative outcome.
 */
export const nodeErrorEmitter = (
  ctx: NodeErrorContext,
): ((
  nodeId: NodeId,
  error: string,
  frameworkError: FrameworkError,
  stack?: string,
) => void) => {
  const { nodeCtx, nodeMap, dagId, nowFn } = ctx;
  return (nodeId, error, frameworkError, stack) => {
    bestEffort("nodeErrorEmitter", "node-error emission", () =>
      emit(nodeCtx, {
        type: "node-error",
        runId: nodeCtx.runId,
        dagId,
        nodeId,
        sideEffects: nodeMap.get(nodeId)?.sideEffects,
        timestamp: new Date(nowFn()),
        error,
        ...(stack !== undefined ? { stack } : {}),
        frameworkError,
      }),
    );
  };
};
