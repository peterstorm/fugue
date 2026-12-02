// The one rule for what a failed or parked wave carries into `ctx.outputs`.
// Pure; shared by the retry policy (`handleNodeFailed`) and the park transition.

import type { DagMachineContextPersisted } from "./types.js";
import type { NodeId } from "../types/ids.js";

/**
 * Merge the outputs of siblings that completed in a failed or parked wave into
 * the context, so a retry or a resume does not re-run their side effects. A
 * sibling's output wins over an existing entry for the same node. Absent or
 * empty ⇒ the context is returned unchanged.
 */
export const withPartialOutputs = (
  ctx: DagMachineContextPersisted,
  partialOutputs: ReadonlyMap<NodeId, unknown> | undefined,
): DagMachineContextPersisted =>
  partialOutputs === undefined || partialOutputs.size === 0
    ? ctx
    : { ...ctx, outputs: new Map([...ctx.outputs, ...partialOutputs]) };
