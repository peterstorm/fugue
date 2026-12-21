/**
 * Freshness index — the write-side of the witness contract (ADR-0025). The
 * witness primitives live in `witness.ts` and are re-exported here.
 */
export type { WitnessKind, ResourceName, Witness, WitnessValue, FreshnessExecutionEpoch } from "./witness.js";
export { resourceName, __brandResourceName, witnessValue, witness, stampWitness, __brandWitness, isWitnessKind, freshnessExecutionEpoch, __brandFreshnessExecutionEpoch } from "./witness.js";
import type { Witness, WitnessKind, FreshnessExecutionEpoch } from "./witness.js";
import { isWitnessKind, __brandFreshnessExecutionEpoch } from "./witness.js";

import type { RunId, NodeId } from "./ids.js";
import { __brandRunId, __brandNodeId } from "./ids.js";
import type { Result } from "./result.js";
import type { FrameworkError } from "./errors.js";
import type { WitnessCapturedEvent, WriteAttemptedEvent } from "./events.js";
import type { WriteEntry } from "./witness.js";

export interface FreshnessConflict {
  /** The write node that is conditioned on a stale witness. */
  readonly writeNodeId: NodeId;
  readonly writeRunId: RunId;
  /** Owns the conflict resource; consumers read `conditionedOnWitness.resource`. */
  readonly conditionedOnWitness: Witness;
  /** The conflicting write that superseded the conditioned-on witness. */
  readonly conflictingWrite: WriteEntry;
}

export interface FreshnessCheckResult {
  readonly conflicts: readonly FreshnessConflict[];
}

export type { WriteEntry } from "./witness.js";
export { writeEntryOf } from "./witness.js";

export interface FreshnessWriteIdentity {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly executionEpoch: FreshnessExecutionEpoch;
  readonly newWitness: Witness;
}

export const freshnessWriteIdentityOf = (
  event: WriteAttemptedEvent,
): FreshnessWriteIdentity => ({
  runId: event.runId,
  nodeId: event.nodeId,
  executionEpoch: event.executionEpoch,
  newWitness: event.newWitness,
});

/**
 * Adapters, which must agree on one contract: in-memory
 * (`dag-runtime/freshness-check.ts`), Redis (`checkpoint/redis-freshness-index.ts`)
 * and file (`file/freshness-index.ts`).
 */
export interface FreshnessIndex {
  /** Record a successful write for future conflict detection. */
  recordWrite(event: WriteAttemptedEvent): Promise<Result<void, FrameworkError>>;
  /**
   * Ask whether this exact logical write was durably recorded. This is a
   * separate question from conflict selection: a newer write may supersede the
   * requested write without erasing its acknowledgement.
   */
  hasRecordedWrite(
    identity: FreshnessWriteIdentity,
  ): Promise<Result<boolean, FrameworkError>>;
  /**
   * The first write completed after `sinceMs` that superseded `conditionedOn`,
   * or `null`.
   */
  findConflict(
    conditionedOn: Witness,
    sinceMs: number,
  ): Promise<Result<WriteEntry | null, FrameworkError>>;
}

export type { WitnessCapturedEvent, WriteAttemptedEvent };

// Port-owned ZSET member grammar (ADR-0079):
// `[runId, nodeId, fixedWidthExecutionEpoch, witnessKind, witnessValue]`. The
// file backend breaks equal-score ties byte-for-byte on the same bytes as Redis.
const FRESHNESS_EXECUTION_EPOCH_WIDTH = String(Number.MAX_SAFE_INTEGER).length;
const FRESHNESS_EXECUTION_EPOCH_PATTERN = new RegExp(
  `^[0-9]{${FRESHNESS_EXECUTION_EPOCH_WIDTH}}$`,
);

/** Fixed-width decimal keeps Redis's equal-score byte order aligned with numeric epoch order. */
export const freshnessExecutionEpochMember = (
  executionEpoch: FreshnessExecutionEpoch,
): string => String(executionEpoch).padStart(FRESHNESS_EXECUTION_EPOCH_WIDTH, "0");

export const freshnessMemberKey = (
  runId: RunId,
  nodeId: NodeId,
  executionEpoch: FreshnessExecutionEpoch,
  witnessKind: WitnessKind,
  witnessValue: string,
): string => {
  if (typeof witnessValue !== "string" || witnessValue.length === 0) {
    throw new TypeError("Freshness member witness value must be a non-empty string");
  }
  return JSON.stringify([
    runId,
    nodeId,
    freshnessExecutionEpochMember(executionEpoch),
    witnessKind,
    witnessValue,
  ]);
};

export interface FreshnessMemberIdentity {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly executionEpoch: FreshnessExecutionEpoch;
  readonly witnessKind: WitnessKind;
  readonly witnessValue: string;
}

/** Strict parser for the one persisted Redis-member grammar shared by adapters. */
export const parseFreshnessMemberKey = (
  member: string,
): FreshnessMemberIdentity | null => {
  try {
    const parsed: unknown = JSON.parse(member);
    if (!Array.isArray(parsed) || parsed.length !== 5) return null;
    const [rawRunId, rawNodeId, rawEpoch, rawKind, rawValue] = parsed;
    if (
      typeof rawEpoch !== "string" ||
      !FRESHNESS_EXECUTION_EPOCH_PATTERN.test(rawEpoch) ||
      !isWitnessKind(rawKind) ||
      typeof rawValue !== "string" ||
      rawValue.length === 0
    ) {
      return null;
    }
    const numericEpoch = Number(rawEpoch);
    if (!Number.isSafeInteger(numericEpoch)) return null;
    return {
      runId: __brandRunId(rawRunId),
      nodeId: __brandNodeId(rawNodeId),
      executionEpoch: __brandFreshnessExecutionEpoch(numericEpoch),
      witnessKind: rawKind,
      witnessValue: rawValue,
    };
  } catch {
    return null;
  }
};

export const freshnessWriteKey = (
  identity: FreshnessWriteIdentity,
): string => freshnessMemberKey(
  identity.runId,
  identity.nodeId,
  identity.executionEpoch,
  identity.newWitness.kind,
  identity.newWitness.value,
);

/**
 * Redis compares equal-score ZSET members as unsigned byte strings; the
 * conflict-winner rule must agree across adapters, so the comparator is
 * port-owned alongside the member grammar it orders.
 */
export const compareFreshnessMemberKeys = (left: string, right: string): number => {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const sharedLength = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
};

/**
 * The freshness singleton lifetime (FR-032). Independent of the checkpoint
 * TTL (`TTL_SECONDS`, FR-027) though currently equal to it (ADR-0079).
 */
export const FRESHNESS_TTL_SECONDS = 86_400;
