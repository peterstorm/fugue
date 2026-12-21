/**
 * In-process spend ledger: a real backend for a single-process deployment (not
 * a test fake). Survives parks, not process death. Keyed by `runId` and never
 * evicted, so it suits only bounded hosts; long-lived processes with unbounded
 * run ids need a durable adapter with TTL ownership.
 */

import type { RunId, Spend } from "@fuguejs/framework";
import { NO_SPEND, addSpend, snapshotSpend } from "@fuguejs/framework";
import { ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { SpendLedgerPort } from "../ports.js";
import type { HostError } from "../domain/host-error.js";

/** `seed` lets tests start with spend already recorded (park/resume). */
export const createInMemorySpendLedger = (
  seed: ReadonlyMap<RunId, Spend> = new Map(),
): SpendLedgerPort => {
  const spendByRun = new Map<RunId, Spend>(
    Array.from(seed, ([runId, spend]) => [runId, snapshotSpend(spend)] as const),
  );
  return {
    metadata: Object.freeze({
      role: "redis-fallback",
      backend: "memory",
      durability: "process",
    }),
    read: async (runId: RunId): Promise<Result<Spend, HostError>> =>
      ok(snapshotSpend(spendByRun.get(runId) ?? NO_SPEND)),
    add: async (runId: RunId, delta: Spend): Promise<Result<void, HostError>> => {
      // The meter's own monoid, so the ledger cannot disagree with it.
      spendByRun.set(
        runId,
        snapshotSpend(addSpend(spendByRun.get(runId) ?? NO_SPEND, delta)),
      );
      return ok(undefined);
    },
  };
};
