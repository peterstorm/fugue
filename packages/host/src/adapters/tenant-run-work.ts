/**
 * The supervisor's read of a tenant's runs (ADR-0135), over its own Redis
 * connection. It only reads, except that listing drops ids whose run is gone.
 */

import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { epochMsOf } from "../domain/duration.js";
import type { TenantId } from "../domain/tenant.js";
import { createRedisDecisionStore } from "../hitl/adapters/decision-store.js";
import { createRedisRunStore } from "../hitl/adapters/run-store.js";
import { createRunLeaseAuthority } from "../hitl/ports.js";
import { tenantHasWork } from "../hitl/run-work.js";
import type { RedisPort } from "../ports.js";
import { requireHitlRedisPort } from "./redis-connectivity.js";

export const createTenantRunWork = (
  redis: RedisPort,
  config: { readonly ttlSec: number; readonly clock: () => number },
): ((tenant: TenantId) => Promise<Result<boolean, HostError>>) => {
  const hitlRedis = requireHitlRedisPort(redis);
  // It holds no lease, so nothing here can write to a run.
  const { verifier } = createRunLeaseAuthority();
  const { ttlSec } = config;
  // No logger: the tenant's own worker reports a corrupt record, and this would repeat it at every sweep.
  return (tenant) =>
    tenantHasWork(
      {
        runStore: createRedisRunStore(hitlRedis, tenant, { ttlSec }, verifier),
        decisions: createRedisDecisionStore(hitlRedis, tenant, { ttlSec }),
      },
      epochMsOf(config.clock()),
    );
};
