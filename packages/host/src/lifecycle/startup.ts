/**
 * Startup preconditions: Redis PING, sync config, initial clone + DAG load.
 * The full boot sequence is orchestrated in host.ts.
 *
 * @satisfies FR-006 — host refuses to start if Redis is unreachable
 * @satisfies NFR-020 — host logs startup/shutdown lifecycle events
 */

import { ok } from "@fuguejs/framework";
import type { Result, GitSha } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { HostConfig } from "../domain/config.js";
import type { Registry } from "../domain/registry.js";
import type { GitPort, ModuleLoaderPort, RedisConnectivityPort } from "../ports.js";
import { initialSync } from "../sync/sync-loop.js";
import type { SyncConfig, SyncLogger } from "../sync/sync-loop.js";

export interface BootResult {
  readonly registry: Registry;
  readonly sha: GitSha;
  readonly syncConfig: SyncConfig;
}

export interface StartupDeps {
  readonly config: HostConfig;
  readonly redis: RedisConnectivityPort;
  readonly git: GitPort;
  readonly loader: ModuleLoaderPort;
  readonly logger: SyncLogger;
}

/** Logs and returns the failed PING Result; the caller owns startup refusal (FR-006). */
export const validateRedis = async (
  redis: RedisConnectivityPort,
  logger: SyncLogger,
): Promise<Result<void, HostError>> => {
  logger.info("Validating Redis connectivity...");
  const result = await redis.ping();
  if (!result.ok) {
    logger.error("Redis is unreachable — host cannot start", {
      error: result.error,
    });
    return result;
  }
  logger.info("Redis connectivity validated");
  return ok(undefined);
};

export const buildSyncConfig = (config: HostConfig, clock: () => number = Date.now): SyncConfig => {
  const isLocalMode = config.DAGS_LOCAL_PATH !== undefined && config.DAGS_LOCAL_PATH !== "";
  const repoPath = isLocalMode
    ? config.DAGS_LOCAL_PATH!
    : `/tmp/fugue-dags-${clock()}`;

  return {
    repoPath,
    // A local directory is never cloned; the cross-field check requires the URL otherwise.
    repoUrl: config.DAGS_REPO_URL ?? "",
    branch: config.DAGS_REPO_BRANCH,
    pollIntervalMs: config.DAGS_POLL_INTERVAL_MS,
    isLocalMode,
    hostTimeoutDefaults: {
      defaultTimeoutMs: config.DEFAULT_DAG_TIMEOUT_MS,
      maxTimeoutMs: config.MAX_DAG_TIMEOUT_MS,
      defaultMaxConcurrent: config.DEFAULT_DAG_CONCURRENCY,
      defaultCacheTtlMs: config.DEFAULT_CACHE_TTL_MS,
      defaultCheckpointTtlMs: config.DEFAULT_CHECKPOINT_TTL_MS,
    },
  };
};

/** @satisfies FR-006, NFR-020 */
export const executeStartup = async (
  deps: StartupDeps,
): Promise<Result<BootResult, HostError>> => {
  const { config, redis, git, loader, logger } = deps;

  logger.info("Starting host boot sequence...", { port: config.PORT });
  const redisResult = await validateRedis(redis, logger);
  if (!redisResult.ok) {
    return redisResult as Result<never, HostError>;
  }

  const syncConfig = buildSyncConfig(config);
  logger.info("Sync config resolved", {
    isLocalMode: syncConfig.isLocalMode,
    repoPath: syncConfig.repoPath,
    pollIntervalMs: syncConfig.pollIntervalMs,
  });

  logger.info("Performing initial sync...");
  const syncResult = await initialSync(git, loader, syncConfig, logger);
  if (!syncResult.ok) {
    logger.error("Initial sync failed — host cannot start", {
      error: syncResult.error,
    });
    return syncResult as Result<never, HostError>;
  }

  logger.info("Boot sequence complete", {
    dagCount: syncResult.value.registry.dags.size,
    sha: syncResult.value.sha,
  });

  return ok({
    registry: syncResult.value.registry,
    sha: syncResult.value.sha,
    syncConfig,
  });
};
