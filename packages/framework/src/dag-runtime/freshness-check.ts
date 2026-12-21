/**
 * Freshness check — stale-read → write hazard detection: a `writes` node whose
 * `conditionedOn` witness was superseded by an intervening write to the same
 * resource. This is the single-process form; cross-process detection uses the
 * Redis (`checkpoint/redis-freshness-index.ts`) or durable file
 * (`file/freshness-index.ts`, FR-030) adapters.
 */

import type { WitnessCapturedEvent, WriteAttemptedEvent } from "../types/events.js";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { ok } from "../types/result.js";
import { freshnessWriteKey, writeEntryOf } from "../types/freshness.js";
import type {
  FreshnessConflict,
  FreshnessCheckResult,
  FreshnessIndex,
  FreshnessWriteIdentity,
  WriteEntry,
} from "../types/freshness.js";

export type {
  FreshnessConflict,
  FreshnessCheckResult,
  FreshnessIndex,
  FreshnessWriteIdentity,
  WriteEntry,
};

/**
 * Batch freshness check over an event log. Not on the runtime path (which uses
 * `FreshnessIndex.findConflict` incrementally): it serves forensics on exported
 * logs, and is the differential oracle `freshness-check-property.test.ts` checks
 * `InMemoryFreshnessIndex` against. Deliberately not re-exported from the barrel.
 *
 * Walks completed writes in time order: a write conflicts when the latest write
 * under its `conditionedOn.resource` produced a different value; each write is
 * then recorded under `newWitness.resource` (a write may read A and witness B).
 */
export const checkFreshness = (
  _witnessEvents: readonly WitnessCapturedEvent[],
  writeEvents: readonly WriteAttemptedEvent[],
): FreshnessCheckResult => {
  const latestWriteByResource = new Map<string, WriteEntry>();

  // Witness events remain part of the forensic API; the rule uses only completed writes.
  const timeline = [...writeEvents].sort((a, b) => a.succeededAtMs - b.succeededAtMs);
  const conflicts: FreshnessConflict[] = [];

  for (const event of timeline) {
    const latest = latestWriteByResource.get(event.conditionedOn.resource);

    if (latest !== undefined && latest.newWitness.value !== event.conditionedOn.value) {
      conflicts.push({
        writeNodeId: event.nodeId,
        writeRunId: event.runId,
        conditionedOnWitness: event.conditionedOn,
        conflictingWrite: writeEntryOf(latest),
      });
    }

    latestWriteByResource.set(event.newWitness.resource, writeEntryOf(event));
  }

  return { conflicts };
};

/**
 * In-memory, single-process freshness index. Bounded: at most
 * `maxEntriesPerResource` entries per resource (default 1000) and `maxResources`
 * resources (default 10000), evicting the oldest resource on overflow.
 */
export class InMemoryFreshnessIndex implements FreshnessIndex {
  private readonly writes = new Map<string, WriteEntry[]>();
  private readonly recordedWriteKeys = new Map<string, Set<string>>();
  private readonly maxEntries: number;
  private readonly maxResources: number;
  /** Insertion-order tracking for LRU eviction of resources. */
  private readonly resourceOrder: string[] = [];
  /** Prevents duplicate entries in resourceOrder. */
  private readonly resourceSet = new Set<string>();
  /** Cursor into resourceOrder for O(1) amortized eviction. */
  private evictCursor = 0;

  constructor(opts?: { maxEntriesPerResource?: number; maxResources?: number }) {
    this.maxEntries = opts?.maxEntriesPerResource ?? 1000;
    this.maxResources = opts?.maxResources ?? 10_000;
  }

  private dropResource(resource: string): void {
    this.writes.delete(resource);
    this.recordedWriteKeys.delete(resource);
    this.resourceSet.delete(resource);
  }

  // Bounded scan: try up to 100 candidates before the caller falls back to
  // Map iteration order. Returns whether a live resource was evicted.
  private evictScannedResource(): boolean {
    const MAX_SCAN = 100;
    for (let i = 0; i < MAX_SCAN && this.evictCursor < this.resourceOrder.length; i++) {
      const candidate = this.resourceOrder[this.evictCursor]!;
      this.evictCursor++;
      if (this.writes.has(candidate)) {
        this.dropResource(candidate);
        return true;
      }
    }
    return false;
  }

  // Fallback: if the scan budget is exhausted, evict the first live key via Map iteration.
  private evictFirstLiveResource(): void {
    const firstKey = this.writes.keys().next().value;
    if (firstKey !== undefined) this.dropResource(firstKey);
  }

  // Compact: when the cursor has consumed more than half the array, trim the
  // consumed prefix so resourceOrder does not grow unboundedly.
  private compactResourceOrder(): void {
    if (this.evictCursor > this.resourceOrder.length / 2) {
      this.resourceOrder.splice(0, this.evictCursor);
      this.evictCursor = 0;
    }
  }

  // New resource: evict the oldest one when at global capacity, then track it.
  private admitNewResource(resource: string): void {
    if (this.writes.size >= this.maxResources) {
      if (!this.evictScannedResource()) this.evictFirstLiveResource();
      this.compactResourceOrder();
    }
    if (!this.resourceSet.has(resource)) {
      this.resourceOrder.push(resource);
      this.resourceSet.add(resource);
    }
  }

  // Insert the entry into its resource window: timestamp-ordered, bounded to
  // the newest `maxEntries`, with acknowledgements rebuilt from the window.
  private retainEntry(resource: string, entry: WriteEntry): void {
    const entries = this.writes.get(resource) ?? [];
    entries.push(entry);
    // Stable timestamp order makes the tail authoritative even when completion
    // callbacks arrive out of order; equal timestamps retain arrival ordering.
    entries.sort((left, right) => left.succeededAtMs - right.succeededAtMs);
    if (entries.length > this.maxEntries) {
      entries.splice(0, entries.length - this.maxEntries);
    }
    this.writes.set(resource, entries);
    // Rebuilt from the retained window so the identity set stays bounded too.
    this.recordedWriteKeys.set(resource, new Set(entries.map(freshnessWriteKey)));
  }

  /** Never fails in memory; callers still check `.ok`, since other adapters can. */
  async recordWrite(event: WriteAttemptedEvent): Promise<Result<void, FrameworkError>> {
    const resource = event.newWitness.resource;
    const entry: WriteEntry = writeEntryOf(event);
    if (!this.writes.has(resource)) this.admitNewResource(resource);
    this.retainEntry(resource, entry);
    return ok(undefined);
  }

  async hasRecordedWrite(
    identity: FreshnessWriteIdentity,
  ): Promise<Result<boolean, FrameworkError>> {
    return ok(
      this.recordedWriteKeys
        .get(identity.newWitness.resource)
        ?.has(freshnessWriteKey(identity)) ?? false,
    );
  }

  /**
   * The write that superseded `conditionedOn`, or `null`. The window is kept in
   * `succeededAtMs` order, so the latest write is its last entry. `sinceMs === 0`
   * asks "any write ever"; otherwise "any write since `sinceMs`".
   */
  async findConflict(
    conditionedOn: import("../types/freshness.js").Witness,
    sinceMs: number,
  ): Promise<Result<WriteEntry | null, FrameworkError>> {
    const { resource, value: conditionedOnValue } = conditionedOn;
    const latest = this.writes.get(resource)?.at(-1);
    if (latest === undefined || latest.newWitness.value === conditionedOnValue) return ok(null);
    return sinceMs === 0 || latest.succeededAtMs >= sinceMs ? ok(latest) : ok(null);
  }

  /** Clear all entries. Useful for testing. */
  clear(): void {
    this.writes.clear();
    this.recordedWriteKeys.clear();
    this.resourceOrder.length = 0;
    this.resourceSet.clear();
    this.evictCursor = 0;
  }
}
