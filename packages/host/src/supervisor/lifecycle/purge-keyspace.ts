/**
 * Tenant keyspace purge (multi-tenant spec FR-030, SC-010): the scan + delete leaf
 * that reclaims every `fugue:<tenant>:*` key during the grace-window sweep, and
 * the `bull:<queue>:*` keys a worker's BullMQ wakeup queue left before 0.31.0
 * (ADR-0145).
 *
 * Runs over the supervisor/admin connection: `scan` is denied on the per-tenant
 * worker ACL (see `secrets/redis-acl.ts`).
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { RedisPort } from "../../ports.js";
import type { TenantId } from "../../domain/tenant.js";
import { hitlQueueName } from "../../hitl/adapters/run-queue.js";

export type KeyspacePurgeRedis = Pick<RedisPort, "scan" | "del">;

/** Every pattern a tenant's keys live under: its own keyspace, then the legacy BullMQ queue. */
const tenantKeyPatterns = (tenant: TenantId): readonly string[] => [`fugue:${tenant}:*`, `bull:${hitlQueueName(tenant)}:*`];

type PatternPurge = { readonly deleted: number; readonly firstError: HostError | undefined };

const purgePattern = async (redis: KeyspacePurgeRedis, pattern: string): Promise<Result<PatternPurge, HostError>> => {
  let cursor = "0";
  let deleted = 0;
  let firstError: HostError | undefined;
  do {
    const scanR = await redis.scan(pattern, cursor);
    if (!scanR.ok) return err(scanR.error);
    for (const key of scanR.value.keys) {
      const delR = await redis.del(key);
      if (!delR.ok) {
        firstError ??= delR.error;
        continue;
      }
      deleted += delR.value;
    }
    cursor = scanR.value.cursor;
  } while (cursor !== "0");
  return ok({ deleted, firstError });
};

/**
 * Scan + delete every key of the tenant's patterns. Idempotent: an empty keyspace returns 0.
 *
 * Best-effort per key: one failing `del` must not wedge reclamation of the rest,
 * so every key is attempted and the first `del` error is returned afterwards (the
 * sweep then retries). A `scan` failure aborts immediately: without a cursor
 * enumeration cannot continue.
 */
export const purgeTenantKeyspace = async (
  redis: KeyspacePurgeRedis,
  tenant: TenantId,
): Promise<Result<number, HostError>> => {
  let deleted = 0;
  let firstError: HostError | undefined;
  for (const pattern of tenantKeyPatterns(tenant)) {
    const purged = await purgePattern(redis, pattern);
    if (!purged.ok) return purged;
    deleted += purged.value.deleted;
    firstError ??= purged.value.firstError;
  }
  return firstError !== undefined ? err(firstError) : ok(deleted);
};
