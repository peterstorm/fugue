/**
 * The supervisor's team-token stores (ADR-0113): one construction for every
 * store the supervisor opens, all under the host's digest posture.
 *
 * - The platform store is keyed under the reserved platform tenant:
 *   token→team resolution is a platform-boundary concern, and the registry
 *   view maps the resolved team to its owning tenant.
 * - Each tenant's own store is the one its worker re-authenticates against;
 *   bootstrap seeds both.
 *
 * Opening reports the platform store's posture and census. An unkeyed posture
 * is a warning here: every tenant's team tokens are digested on Redis the
 * supervisor shares with them all.
 */

import { createRedisTokenStore, reportTokenStoreAtBoot, tokenStoreRedisOf } from "../adapters/token-store.js";
import type { TenantId } from "../domain/tenant-id.js";
import type { TokenDigestPosture } from "../domain/token-digest.js";
import type { LogPort, RedisPort, TokenDigestCensusPort, TokenStorePort } from "../ports.js";

export type SupervisorTokenStores = {
  /** The platform tenant's store: where supervisor routing resolves a team token. */
  readonly platform: TokenStorePort & TokenDigestCensusPort;
  /** A tenant's own store, which its worker re-authenticates against. */
  readonly tenant: (tenant: TenantId) => TokenStorePort;
};

export const openSupervisorTokenStores = async (
  posture: TokenDigestPosture,
  redis: RedisPort,
  platformTenant: TenantId,
  logger: LogPort,
): Promise<SupervisorTokenStores> => {
  const transactional = tokenStoreRedisOf(redis);
  const storeOf = (tenant: TenantId) => createRedisTokenStore(transactional, tenant, posture, logger);
  const platform = storeOf(platformTenant);
  await reportTokenStoreAtBoot(platform, logger, "warn");
  return { platform, tenant: storeOf };
};
