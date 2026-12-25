/**
 * Redis-backed spend ledger, durable across process death.
 *
 * Each append is one MULTI/EXEC on one hash key (markers, nonzero sums, then the
 * TTL refresh), serialized locally and WATCH-guarded against other processes;
 * a null EXEC retries from a fresh read. A failed acknowledgement is ambiguous,
 * so an append failure is returned typed and the additive delta is never retried.
 * `retain` renews the TTL alone, for a run that saves a checkpoint without spending.
 *
 * @satisfies FR-B-006 — spend is durable per runId
 */

import type { DagId, RunId } from "@fuguejs/framework";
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
  readonly retainSpend: NonNullable<RedisPort["retainSpend"]>;
};

/** Narrow a `RedisPort` to the ledger surface, or say exactly what is missing. */
export const spendLedgerRedis = (redis: RedisPort): Result<SpendLedgerRedis, HostError> => {
  // TypeScript cannot narrow from the computed `missing`, hence the explicit guard too.
  const required = [
    ["hGetAll", redis.hGetAll],
    ["appendSpend", redis.appendSpend],
    ["retainSpend", redis.retainSpend],
  ] as const;
  const missing = required.filter(([, method]) => method === undefined).map(([name]) => name);
  if (
    redis.hGetAll === undefined ||
    redis.appendSpend === undefined ||
    redis.retainSpend === undefined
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
    retainSpend: redis.retainSpend.bind(redis),
  });
};

export interface RedisSpendLedgerDeps {
  readonly redis: SpendLedgerRedis;
  readonly tenant: TenantId;
  readonly dagId: DagId;
  /**
   * Idle lifetime of a run's spend record, renewed on every append and `retain`. At least
   * the checkpoint's: a spend record that expired while its checkpoint survived
   * would resume the run with a refilled budget.
   */
  readonly ttlSec: number;
}

/** The port plus the renewal only an expiring backend needs. */
export interface RedisSpendLedger extends SpendLedgerPort {
  /** Restart the record's TTL. A run that has not spent has no record, and that is not an error. */
  readonly retain: (runId: RunId) => Promise<Result<void, HostError>>;
}

/** A port that throws is an `Err` like any other failure. */
const acrossPort = async <T>(
  method: keyof SpendLedgerRedis,
  operation: string,
  call: () => Promise<Result<T, HostError>>,
): Promise<Result<T, HostError>> => {
  try {
    return await call();
  } catch (error) {
    const message = safeErrorMessage(error);
    return err(internalInvariantViolated(
      `SpendLedgerRedis.${method} threw across the port boundary: ${message}`,
      { operation, error: message },
    ));
  }
};

/** A Redis-backed `SpendLedgerPort` for one tenant + DAG, built per NodeContext. */
export const createRedisSpendLedger = (deps: RedisSpendLedgerDeps): RedisSpendLedger => {
  const { redis, tenant, dagId, ttlSec } = deps;
  const key = (runId: RunId): string => buildSpendKey(tenant, dagId, runId);

  return {
    metadata: Object.freeze({
      role: "authoritative",
      backend: "redis",
      durability: "restart",
    }),
    read: (runId) => acrossPort("hGetAll", "spend-ledger read", async () => {
      const stored = await redis.hGetAll(key(runId));
      if (!stored.ok) return stored;
      const parsed = spendOfHash(stored.value);
      return parsed.ok
        ? parsed
        : err(internalInvariantViolated(
            "Stored Redis spend record is malformed",
            { field: parsed.error.field, reason: parsed.error.reason },
          ));
    }),
    add: (runId, delta) => acrossPort("appendSpend", "spend-ledger append", () =>
      redis.appendSpend({ key: key(runId), delta, ttlSec })),
    retain: (runId) => acrossPort("retainSpend", "spend-ledger retain", () =>
      redis.retainSpend({ key: key(runId), ttlSec })),
  };
};
