/**
 * Tenant keyspace purge (multi-tenant spec FR-030, SC-010): the scan + delete leaf
 * that reclaims every `fugue:<tenant>:*` key during the grace-window sweep.
 *
 * Runs over the supervisor/admin connection: `scan` is denied on the per-tenant
 * worker ACL (see `secrets/redis-acl.ts`).
 */

import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { RedisPort } from "../../ports.js";
import type { TenantId } from "../../domain/tenant.js";

export type KeyspacePurgeRedis = Pick<RedisPort, "scan" | "del">;

/**
 * Scan + delete every `fugue:<tenant>:*` key. Idempotent: an empty keyspace returns 0.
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
  const pattern = `fugue:${tenant}:*`;
  let cursor = "0";
  let deleted = 0;
  let firstError: HostError | undefined;
  do {
    const scanR = await redis.scan(pattern, cursor);
    if (!scanR.ok) return err(scanR.error);
    for (const key of scanR.value.keys) {
      const delR = await redis.del(key);
      if (!delR.ok) {
        if (firstError === undefined) firstError = delR.error;
        continue;
      }
      deleted += delR.value;
    }
    cursor = scanR.value.cursor;
  } while (cursor !== "0");
  return firstError !== undefined ? err(firstError) : ok(deleted);
};
