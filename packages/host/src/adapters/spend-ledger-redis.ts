/**
 * Redis-backed spend ledger, durable across process death.
 *
 * Each append is one MULTI/EXEC on one hash key (markers, nonzero sums, then the
 * TTL refresh), serialized locally and WATCH-guarded against other processes;
 * a null EXEC retries from a fresh read. A failed acknowledgement is ambiguous,
 * so an append failure is returned typed and the additive delta is never retried.
 *
 * @satisfies FR-B-006 — spend is durable per runId
 */

import type { DagId, RunId, Spend } from "@fuguejs/framework";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { RedisPort, SpendLedgerPort } from "../ports.js";
import type { HostError } from "../domain/host-error.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { TenantId } from "../domain/tenant.js";
import { buildSpendKey } from "../domain/cache-keys.js";
import { spendOfHash } from "../domain/spend-record.js";

/**
 * The Redis surface a ledger needs, proven present at construction (the methods
 * are optional on `RedisPort`). A missing one makes the caller fall back to the
 * in-process ledger rather than fail.
 */
export type SpendLedgerRedis = {
  readonly hGetAll: NonNullable<RedisPort["hGetAll"]>;
  readonly appendSpend: NonNullable<RedisPort["appendSpend"]>;
  readonly commitCheckpointAndRetainSpend: NonNullable<
    RedisPort["commitCheckpointAndRetainSpend"]
  >;
};

/** Narrow a `RedisPort` to the ledger surface, or say exactly what is missing. */
export const spendLedgerRedis = (redis: RedisPort): Result<SpendLedgerRedis, HostError> => {
  // TypeScript cannot narrow from the computed `missing`, hence the explicit guard too.
  const required = [
    ["hGetAll", redis.hGetAll],
    ["appendSpend", redis.appendSpend],
    ["commitCheckpointAndRetainSpend", redis.commitCheckpointAndRetainSpend],
  ] as const;
  const missing = required.filter(([, method]) => method === undefined).map(([name]) => name);
  if (
    redis.hGetAll === undefined ||
    redis.appendSpend === undefined ||
    redis.commitCheckpointAndRetainSpend === undefined
  ) {
    return err({
      kind: "config-invalid",
      message:
        `Redis adapter cannot back the spend ledger — missing: ${missing.join(", ")}. ` +
        `A per-run LLM budget cannot be durable without them.`,
    });
  }
  return ok({
    hGetAll: redis.hGetAll.bind(redis),
    appendSpend: redis.appendSpend.bind(redis),
    commitCheckpointAndRetainSpend:
      redis.commitCheckpointAndRetainSpend.bind(redis),
  });
};

export interface RedisSpendLedgerDeps {
  readonly redis: SpendLedgerRedis;
  readonly tenant: TenantId;
  readonly dagId: DagId;
  /**
   * Idle lifetime of a run's spend record, refreshed on every append. Absent
   * means no expiry, matching the checkpoint: a spend record that expired while
   * its checkpoint survived would resume the run with a refilled budget.
   */
  readonly ttlSec?: number;
}

/** A Redis-backed `SpendLedgerPort` for one tenant + DAG, built per NodeContext. */
export const createRedisSpendLedger = (deps: RedisSpendLedgerDeps): SpendLedgerPort => {
  const { redis, tenant, dagId, ttlSec } = deps;
  const key = (runId: RunId): string => buildSpendKey(tenant, dagId, runId);

  return {
    metadata: Object.freeze({
      role: "authoritative",
      backend: "redis",
      durability: "restart",
    }),
    read: async (runId: RunId): Promise<Result<Spend, HostError>> => {
      try {
        const stored = await redis.hGetAll(key(runId));
        if (!stored.ok) return err(stored.error);

        const parsed = spendOfHash(stored.value);
        return parsed.ok
          ? parsed
          : err(internalInvariantViolated(
              "Stored Redis spend record is malformed",
              { field: parsed.error.field, reason: parsed.error.reason },
            ));
      } catch (error) {
        const message = safeErrorMessage(error);
        return err(internalInvariantViolated(
          `SpendLedgerRedis.hGetAll threw across the port boundary: ${message}`,
          { operation: "spend-ledger read", error: message },
        ));
      }
    },

    add: async (runId: RunId, delta: Spend): Promise<Result<void, HostError>> => {
      try {
        return await redis.appendSpend({
          key: key(runId),
          delta,
          ...(ttlSec !== undefined ? { ttlSec } : {}),
        });
      } catch (error) {
        const message = safeErrorMessage(error);
        return err(internalInvariantViolated(
          `SpendLedgerRedis.appendSpend threw across the port boundary: ${message}`,
          { operation: "spend-ledger append", error: message },
        ));
      }
    },
  };
};
