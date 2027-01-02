#!/usr/bin/env -S bun --no-env-file
/**
 * @fuguejs/host — the single-tenant binary: parse config, connect Redis, boot
 * the host and own the process. Side effects only; not part of the library.
 *
 * @satisfies NFR-020 — Host MUST log startup/shutdown lifecycle events
 */

import { createJsonAuditLog } from "./audit-channel.js";
import { buildRuntimeDeps } from "./adapters/runtime-capabilities.js";
import { parseHostConfig, type HostConfig } from "./domain/config.js";
import { formatHostError } from "./domain/host-error.js";
import { createHost } from "./host.js";
import { createRedisConnectivity, disconnectRedisQuietly } from "./adapters/redis-connectivity.js";
import { createHitlQueueBackend } from "./hitl/queue-backend.js";
import {
  closeInfrastructure,
  createJsonConsoleLogger,
  envFileGuardFailure,
  frameworkLoggerOver,
  observabilityResource,
  realProcessSignalPort,
  warnIfRedisUnauthenticated,
  withObservability,
} from "./entrypoint-wiring.js";
import { setFrameworkLogger } from "@fuguejs/framework";
import type { ObservabilityRuntime } from "./adapters/observability.js";
import { bootOwningProcess } from "./lifecycle/signals.js";
import type { LogPort } from "./ports.js";
import type { RedisConnectivityBundle } from "./adapters/redis-connectivity.js";

const parseConfigOrExit = (logger: LogPort): HostConfig => {
  logger.info("Parsing host configuration from environment...");
  const configResult = parseHostConfig(process.env as Record<string, string | undefined>);
  if (!configResult.ok) {
    logger.error(`Configuration error: ${formatHostError(configResult.error)}`);
    logger.error("Host cannot start due to invalid configuration. Set required environment variables and retry.");
    process.exit(1);
  }
  return configResult.value;
};

const connectRedisOrExit = async (config: HostConfig, logger: LogPort): Promise<RedisConnectivityBundle> => {
  const redisResult = await createRedisConnectivity(config.REDIS_URL);
  if (!redisResult.ok) {
    logger.error(`Redis connectivity failed: ${formatHostError(redisResult.error)}`);
    process.exit(1);
  }
  return redisResult.value;
};

// Tracing and domain events first, so every run the host serves carries them;
// drained on every exit path (`withObservability`, the shutdown hook, a failed boot).
const bootHost = (config: HostConfig, redis: RedisConnectivityBundle, logger: LogPort): Promise<void> =>
  withObservability(config, logger, observabilityResource(), (observability) =>
    serveHost(config, redis, logger, observability));

const serveHost = async (
  config: HostConfig,
  redis: RedisConnectivityBundle,
  logger: LogPort,
  observability: ObservabilityRuntime,
): Promise<void> => {
  // Shared with `worker-main.ts` so both topologies offer DAGs the same capabilities.
  const { sharedInfra, git, loader } = await buildRuntimeDeps(config, redis.redis, logger, observability);

  const queueBackend = await createHitlQueueBackend(config, logger);

  // Once booted this binary owns the process: SIGTERM/SIGINT drain then exit
  // (FR-060); an uncaught exception or unhandled rejection exits 1.
  const owned = await bootOwningProcess(
    () =>
      createHost({
        config,
        git,
        loader,
        redis: redis.port,
        sharedInfra,
        logger,
        auditLogger: createJsonAuditLog(),
        queueBackend,
        onShutdown: () => closeInfrastructure({ queueBackend, observability, redis }, logger),
      }),
    { logger, process: realProcessSignalPort },
  );

  if (!owned.ok) {
    logger.error(`Host failed to start: ${formatHostError(owned.error)}`);
    await observability.shutdown();
    await redis.disconnect();
    process.exit(1);
  }

  logger.info("Fugue host is running");
};

const main = async () => {
  const logger = createJsonConsoleLogger();
  setFrameworkLogger(frameworkLoggerOver(logger));
  const envGuard = envFileGuardFailure();
  if (envGuard !== undefined) {
    logger.error(envGuard);
    process.exit(1);
  }

  const config = parseConfigOrExit(logger);
  await warnIfRedisUnauthenticated(logger, config.REDIS_URL);

  const redis = await connectRedisOrExit(config, logger);

  try {
    await bootHost(config, redis, logger);
  } catch (e) {
    await disconnectRedisQuietly(redis.disconnect);
    throw e;
  }
};

main().catch((e) => {
  console.error("Fatal error during host startup:", e);
  process.exit(1);
});
