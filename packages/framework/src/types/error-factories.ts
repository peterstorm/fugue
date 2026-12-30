// Ergonomic factories for FrameworkError values. They take plain string ids
// and brand them, throwing on grammar-invalid ids — except
// `checkpointWriteFailed`, which takes the placeholder address and keeps the
// rejected bytes (`checkpoint-address.ts`).
//
// `fanBudgetRefused` and `fanChildFailed` are the only sanctioned constructors
// of the fan kinds (INV-2, lint rule
// `.claude/linter/rules/inv-2-fan-errors-via-factory.json`). The refusal is
// already complete from `fanRefusal()` (FR-014), so it is not re-validated.

import { nodeId as brandNodeId, runId as brandRunId } from "./ids.js";
import { buildCheckpointWriteFailed } from "./checkpoint-address.js";
import { nonEmptyString } from "./non-empty-string.js";
import type { NodeId, RunId } from "./ids.js";
import type { FrameworkError, MissingCapability, Retriability } from "./errors.js";
import type { FanFailureCauses, FanRefusal, IndexedError } from "./fan-scheduling.js";
import type { Capability } from "./node.js";

const toNodeId = (nid: string | NodeId): NodeId => brandNodeId(nid as string);
const toRunId = (rid: string | RunId): RunId => brandRunId(rid as string);

export {
  buildCheckpointWriteFailed,
  CHECKPOINT_INVALID_NODE_ID,
  CHECKPOINT_INVALID_RUN_ID,
  META_RECORD_NODE_ID,
  stringOf,
} from "./checkpoint-address.js";
export type {
  CheckpointPlaceholderNodeId,
  CheckpointPlaceholderRunId,
  CheckpointWriteFailedError,
  CheckpointWriteNodeAddress,
  CheckpointWriteRunAddress,
} from "./checkpoint-address.js";

/** Ergonomic factories for constructing FrameworkError values with string node/run IDs. */
export const frameworkError = {
  // --- Node-scoped errors ---

  validation: (nid: string | NodeId, message: string, path?: string): FrameworkError =>
    ({ kind: "validation", nodeId: toNodeId(nid), message, ...(path !== undefined ? { path } : {}) }),

  /**
   * This node refuses the caller's request on purpose. `message` reaches the
   * caller, so keep internal state out of it. Throws on a blank `field`.
   */
  requestRejected: (nid: string | NodeId, field: string, message: string): FrameworkError =>
    ({ kind: "request-rejected", nodeId: toNodeId(nid), field: nonEmptyString(field), message }),

  nodeCrash: (nid: string | NodeId, message: string, opts?: {
    retriability?: Retriability;
    stack?: string;
  }): FrameworkError => ({
    kind: "node-crash",
    nodeId: toNodeId(nid),
    message,
    retriability: opts?.retriability ?? "retriable",
    ...(opts?.stack !== undefined ? { stack: opts.stack } : {}),
  }),

  transient: (nid: string | NodeId, message: string, httpStatus?: number): FrameworkError =>
    ({ kind: "transient", nodeId: toNodeId(nid), message, ...(httpStatus !== undefined ? { httpStatus } : {}) }),

  /** `found` must already be a bounded rendering (`safeDiagnosticRender`), never the raw value (FR-F1-005). */
  mapWidthInvalid: (nid: string | NodeId, widthFrom: string, found: string): FrameworkError =>
    ({ kind: "map-width-invalid", nodeId: toNodeId(nid), widthFrom, found }),

  mapWidthExceeded: (nid: string | NodeId, resolvedWidth: number, maxWidth: number): FrameworkError =>
    ({ kind: "map-width-exceeded", nodeId: toNodeId(nid), resolvedWidth, maxWidth }),

  fanBudgetRefused: (nid: string | NodeId, refusal: FanRefusal): FrameworkError =>
    ({ kind: "fan-budget-refused", nodeId: toNodeId(nid), refusal }),

  /** Throws unless `primary` is the unique lowest failure index (FR-021). */
  fanChildFailed: (
    nid: string | NodeId,
    primary: IndexedError<FrameworkError>,
    causes: FanFailureCauses<FrameworkError>,
  ): FrameworkError => {
    const secondary = causes.kind === "refusal" ? [] : causes.secondary;
    const indices = [primary.index, ...secondary.map((s) => s.index)];
    if (secondary.some((s) => s.index <= primary.index) || new Set(indices).size !== indices.length) {
      throw new Error(
        `fanChildFailed: primary index ${primary.index} must be the unique lowest failure index (got ${indices.join(", ")})`,
      );
    }
    return { kind: "fan-child-failed", nodeId: toNodeId(nid), primary, causes };
  },

  rejected: (nid: string | NodeId, reason: string): FrameworkError =>
    ({ kind: "rejected", nodeId: toNodeId(nid), reason }),

  reviewExpired: (nid: string | NodeId): FrameworkError =>
    ({ kind: "review-expired", nodeId: toNodeId(nid) }),

  invalidReroute: (targetNodeId: string | NodeId, message: string): FrameworkError =>
    ({ kind: "invalid-reroute", targetNodeId: toNodeId(targetNodeId), message }),

  retryExhausted: (
    nid: string | NodeId,
    attempts: number,
    lastError: string,
    rootErrorKind: Exclude<FrameworkError["kind"], "retry-exhausted">,
  ): FrameworkError =>
    ({ kind: "retry-exhausted", nodeId: toNodeId(nid), attempts, lastError, rootErrorKind }),

  missingDefaultEdge: (nid: string | NodeId): FrameworkError =>
    ({ kind: "missing-default-edge", nodeId: toNodeId(nid) }),

  predicateMalformed: (nid: string | NodeId, message: string): FrameworkError =>
    ({ kind: "predicate-malformed", nodeId: toNodeId(nid), message }),

  rootExpectsInput: (nid: string | NodeId, message: string): FrameworkError =>
    ({ kind: "root-expects-input", nodeId: toNodeId(nid), message }),

  sourceHasIncoming: (nid: string | NodeId, message: string): FrameworkError =>
    ({ kind: "source-has-incoming", nodeId: toNodeId(nid), message }),

  invalidDagInputEdge: (edge: { readonly from: string; readonly to: string }, message: string): FrameworkError =>
    ({ kind: "invalid-dag-input-edge", edge: { from: edge.from, to: edge.to }, message }),

  outputUnreachable: (outputNodeId: string | NodeId, missedFromNode: string | NodeId): FrameworkError =>
    ({ kind: "output-unreachable-under-routing", outputNodeId: toNodeId(outputNodeId), missedFromNode: toNodeId(missedFromNode) }),

  duplicateEdge: (fromNodeId: string | NodeId, toNodeId_: string | NodeId): FrameworkError =>
    ({ kind: "duplicate-edge", fromNodeId: toNodeId(fromNodeId), toNodeId: toNodeId(toNodeId_) }),

  missingCapability: (
    nid: string | NodeId,
    capability: Capability,
    rest: readonly { readonly nodeId: string | NodeId; readonly capability: Capability }[] = [],
  ): FrameworkError => {
    const head: MissingCapability = { nodeId: toNodeId(nid), capability };
    const tail = rest.map((m) => ({ nodeId: toNodeId(m.nodeId as string), capability: m.capability }));
    return {
      kind: "missing-capability",
      missing: [head, ...tail],
    };
  },

  // --- Run-scoped errors ---

  checkpointMissing: (rid: string | RunId): FrameworkError =>
    ({ kind: "checkpoint-missing", runId: toRunId(rid) }),

  checkpointExpired: (rid: string | RunId, expiredAt: Date | string): FrameworkError =>
    ({
      kind: "checkpoint-expired",
      runId: toRunId(rid),
      expiredAt: typeof expiredAt === "string" ? expiredAt : expiredAt.toISOString(),
    }),

  checkpointCorrupt: (rid: string | RunId, message: string, nid?: string | NodeId): FrameworkError =>
    ({ kind: "checkpoint-corrupt", runId: toRunId(rid), message, ...(nid !== undefined ? { nodeId: toNodeId(nid) } : {}) }),

  checkpointVersionMismatch: (rid: string | RunId, expected: string, actual: string | undefined): FrameworkError =>
    ({ kind: "checkpoint-version-mismatch", runId: toRunId(rid), expected, actual }),

  // Truthful branding: never throws on an invalid id.
  checkpointWriteFailed: (rid: string | RunId, nid: string | NodeId, message: string): FrameworkError =>
    buildCheckpointWriteFailed(rid, nid, message),

  // --- Structural errors ---

  cycleDetected: (nodeIds: readonly (string | NodeId)[]): FrameworkError =>
    ({ kind: "cycle-detected", nodeIds: nodeIds.map((n) => toNodeId(n as string)) }),

  aborted: (reason: string): FrameworkError =>
    ({ kind: "aborted", reason }),

  // --- Infrastructure errors ---

  promptNotFound: (promptName: string, reason: string): FrameworkError =>
    ({ kind: "prompt-not-found", promptName, reason }),

  cacheError: (
    operation: string,
    message: string,
    failureClass?: "transient" | "permanent",
  ): FrameworkError =>
    failureClass === undefined
      ? { kind: "cache-error", operation, message }
      : { kind: "cache-error", operation, message, failureClass },
} as const;
