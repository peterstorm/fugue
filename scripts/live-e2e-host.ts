/**
 * The live end-to-end host entry (examples/live-e2e): the same boot as
 * packages/host/src/main.ts, plus a capability catalog arriving as data.
 *
 * Authority modes live in the code catalog, where every capability is `app`;
 * the only way a catalog marking a capability `delegated` reaches the host is
 * the embedder's `capabilityCatalog` dependency (AS-009, FR-005). This entry is
 * that embedder. `E2E_CAPABILITY_CATALOG` holds the catalog as JSON; it is
 * parsed by the host's own `loadCapabilityCatalog` at boot, which refuses
 * anything malformed. Unset, the code catalog is used, exactly as main.ts.
 */

import { buildRuntimeDeps } from "../packages/host/src/adapters/runtime-capabilities.js";
import { parseHostConfig } from "../packages/host/src/domain/config.js";
import { formatHostError } from "../packages/host/src/domain/host-error.js";
import { createHost } from "../packages/host/src/host.js";
import { createRedisConnectivity, disconnectRedisQuietly } from "../packages/host/src/adapters/redis-connectivity.js";
import { closeHitlQueueBackend, createHitlQueueBackend } from "../packages/host/src/hitl/queue-backend.js";
import { createJsonConsoleLogger, realProcessSignalPort } from "../packages/host/src/entrypoint-wiring.js";
import { bootOwningProcess } from "../packages/host/src/lifecycle/signals.js";

/** The catalog JSON, or undefined for the code catalog. JSON that does not parse is a startup error. */
const catalogFromEnv = (raw: string | undefined): unknown => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed: unknown = JSON.parse(raw);
  return parsed;
};

const main = async (): Promise<void> => {
  const logger = createJsonConsoleLogger();
  const config = parseHostConfig(process.env as Record<string, string | undefined>);
  if (!config.ok) {
    logger.error(`Configuration error: ${formatHostError(config.error)}`);
    process.exit(1);
  }
  const capabilityCatalog = catalogFromEnv(process.env["E2E_CAPABILITY_CATALOG"]);
  if (capabilityCatalog !== undefined) logger.info("live e2e: booting with a catalog from E2E_CAPABILITY_CATALOG");

  const redis = await createRedisConnectivity(config.value.REDIS_URL);
  if (!redis.ok) {
    logger.error(`Redis connectivity failed: ${formatHostError(redis.error)}`);
    process.exit(1);
  }
  try {
    const { sharedInfra, git, loader } = await buildRuntimeDeps(config.value, redis.value.redis, logger);
    const queueBackend = await createHitlQueueBackend(config.value, logger);
    const owned = await bootOwningProcess(
      () =>
        createHost({
          config: config.value,
          git,
          loader,
          redis: redis.value.port,
          sharedInfra,
          logger,
          queueBackend,
          capabilityCatalog,
          onShutdown: async () => {
            await closeHitlQueueBackend(queueBackend, logger);
            await redis.value.disconnect();
          },
        }),
      { logger, process: realProcessSignalPort },
    );
    if (!owned.ok) {
      logger.error(`Host failed to start: ${formatHostError(owned.error)}`);
      await redis.value.disconnect();
      process.exit(1);
    }
    logger.info("Fugue host is running");
  } catch (e) {
    await disconnectRedisQuietly(redis.value.disconnect);
    throw e;
  }
};

main().catch((e: unknown) => {
  console.error("Fatal error during live e2e host startup:", e);
  process.exit(1);
});
