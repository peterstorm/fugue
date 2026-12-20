// The address half of the `checkpoint-write-failed` error variant: the two
// correlated address ADTs, their placeholders, and the one construction path.
// A leaf importing only `ids.js`, which keeps `errors.ts` out of an import
// cycle with `error-factories.ts`.

import {
  ID_PATTERN,
  __brandNodeId,
  __brandRunId,
  nodeId as brandNodeId,
  runId as brandRunId,
} from "./ids.js";
import type { NodeId, RunId } from "./ids.js";

/**
 * Stand-in run address for a rejected raw boundary value. Not a `RunId`, so it
 * cannot be read as a real run's address.
 */
export type CheckpointPlaceholderRunId = string & {
  readonly __checkpointPlaceholder: "run";
};

/** Node-address twin of {@link CheckpointPlaceholderRunId}. */
export type CheckpointPlaceholderNodeId = string & {
  readonly __checkpointPlaceholder: "node";
};

/**
 * Run address of a failed checkpoint write: a real `runId`, or the placeholder
 * with the rejected raw bytes in `invalidRunId`.
 */
export type CheckpointWriteRunAddress =
  | { readonly runId: RunId; readonly invalidRunId?: undefined }
  | { readonly runId: CheckpointPlaceholderRunId; readonly invalidRunId: string };

/**
 * Node address of a failed checkpoint write — the twin of
 * {@link CheckpointWriteRunAddress}.
 *
 * Known residual: `META_RECORD_NODE_ID` inhabits the first arm; telling "no
 * node was being written" apart needs a persisted-format change.
 */
export type CheckpointWriteNodeAddress =
  | { readonly nodeId: NodeId; readonly invalidNodeId?: undefined }
  | { readonly nodeId: CheckpointPlaceholderNodeId; readonly invalidNodeId: string };

/** A checkpoint write that failed at a persistence boundary. */
export type CheckpointWriteFailedError = {
  readonly kind: "checkpoint-write-failed";
  readonly message: string;
} & CheckpointWriteRunAddress &
  CheckpointWriteNodeAddress;

/** The canonical placeholders for a rejected raw id (truthful branding, ADR-0080). */
export const CHECKPOINT_INVALID_RUN_ID: CheckpointPlaceholderRunId =
  brandRunId("checkpoint_invalid_run") as string as CheckpointPlaceholderRunId;
export const CHECKPOINT_INVALID_NODE_ID: CheckpointPlaceholderNodeId =
  brandNodeId("checkpoint_invalid_node") as string as CheckpointPlaceholderNodeId;

/** The node address of a metadata-scoped write failure, where no DAG node was being written. */
export const META_RECORD_NODE_ID: NodeId = __brandNodeId("checkpoint_meta");

/**
 * Total renderer for a rejected raw boundary value: strings unmodified
 * (`formatFrameworkError` bounds them), anything else stringified, or
 * `<unprintable>` when that throws (FR-040).
 */
export const stringOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "<unprintable>";
  }
};

// `typeof` first: `RegExp.test` coerces non-strings.
const checkpointRunAddress = (runIdRaw: unknown): CheckpointWriteRunAddress =>
  typeof runIdRaw === "string" && ID_PATTERN.test(runIdRaw)
    ? { runId: __brandRunId(runIdRaw) }
    : { runId: CHECKPOINT_INVALID_RUN_ID, invalidRunId: stringOf(runIdRaw) };

// `undefined` means the meta record, distinct from "present but unparseable".
const checkpointNodeAddress = (
  nodeIdRaw: unknown | undefined,
): CheckpointWriteNodeAddress => {
  if (nodeIdRaw === undefined) return { nodeId: META_RECORD_NODE_ID };
  return typeof nodeIdRaw === "string" && ID_PATTERN.test(nodeIdRaw)
    ? { nodeId: __brandNodeId(nodeIdRaw) }
    : { nodeId: CHECKPOINT_INVALID_NODE_ID, invalidNodeId: stringOf(nodeIdRaw) };
};

/** The one `checkpoint-write-failed` construction path. */

export const buildCheckpointWriteFailed = (
  runIdRaw: unknown,
  nodeIdRaw: unknown | undefined,
  message: string,
): CheckpointWriteFailedError => ({
  kind: "checkpoint-write-failed",
  ...checkpointRunAddress(runIdRaw),
  ...checkpointNodeAddress(nodeIdRaw),
  message,
});
