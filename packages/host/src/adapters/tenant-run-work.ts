/**
 * The supervisor's read of a tenant's runs (ADR-0135), over its own Redis
 * connection. It only reads, except that listing prunes finished, leaked and
 * malformed ids from the active index.
 */

import { err, ok, tryRunId } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { durationOfSeconds, epochMsOf } from "../domain/duration.js";
import type { Tenant, TenantId } from "../domain/tenant.js";
import { createRedisDecisionStore } from "../hitl/adapters/decision-store.js";
import { createRedisRunStore, runRecordKey } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../hitl/ports.js";
import { runRetentionSecOf } from "../hitl/review-window.js";
import { tenantHasWork } from "../hitl/run-work.js";
import type { LogPort, RedisPort, RunTenantPort } from "../ports.js";
import { requireHitlRedisPort } from "./redis-connectivity.js";

/** The stores name the run, not whose it is: a worker serves one tenant, the supervisor all. */
const namingTenant = (logger: LogPort, tenant: TenantId): LogPort => ({
  info: (message, data) => logger.info(message, { ...data, tenant }),
  warn: (message, data) => logger.warn(message, { ...data, tenant }),
  error: (message, data) => logger.error(message, { ...data, tenant }),
});

/**
 * The supervisor's read of which active tenant owns a run (ADR: multi-tenant
 * signed-in users). The lookup is an I/O port; the tenant resolution itself
 * stays pure over the registry view.
 */
export const createRunTenantPort = (
  redis: Pick<RedisPort, "get">,
  activeTenants: () => readonly Tenant[],
): RunTenantPort => ({
  tenantOfRun: async (rawRunId) => {
    const parsed = tryRunId(rawRunId);
    if (!parsed.ok) return ok(undefined); // unread-failure: an invalid run id names no run to own
    for (const tenant of activeTenants()) {
      const raw = await redis.get(runRecordKey(tenant.id, parsed.value));
      if (!raw.ok) return err(raw.error);
      if (raw.value !== null) return ok(tenant);
    }
    return ok(undefined);
  },
});

export const createTenantRunWork = (
  redis: RedisPort,
  config: { readonly hostWindowSec: number; readonly clock: () => number; readonly logger: LogPort },
): ((tenant: TenantId) => Promise<Result<boolean, HostError>>) => {
  const hitlRedis = requireHitlRedisPort(redis);
  // The run store wants one for its writes; `tenantHasWork` sees only its reads.
  const { verifier } = createRunLeaseAuthority();
  // Only a write needs the TTL, and nothing here writes a run.
  const ttlSec = runRetentionSecOf(config.hostWindowSec);
  const hostWindow = durationOfSeconds(config.hostWindowSec);
  return (tenant) => {
    // Nobody else reports a run that cannot be read while its tenant has no worker.
    const logger = namingTenant(config.logger, tenant);
    return tenantHasWork(
      {
        runStore: createRedisRunStore(hitlRedis, tenant, { ttlSec }, verifier, logger),
        decisions: createRedisDecisionStore(hitlRedis, tenant, { ttlSec }, logger),
      },
      { nowMs: epochMsOf(config.clock()), hostWindow },
    );
  };
};
