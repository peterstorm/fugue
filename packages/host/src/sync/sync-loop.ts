/**
 * Periodic git sync: pull (remote mode), read SHA, short-circuit if unchanged,
 * `bun install` on lockfile change, load all DAGs into a frozen registry. The
 * registry swap is performed by host.ts. One DAG's import failure never blocks others.
 *
 * @satisfies FR-001 — Poll git branch at configurable interval and detect new commits
 * @satisfies FR-005 — Run bun install if the lockfile (bun.lock / bun.lockb) changed between commits
 * @satisfies FR-002 — Discover DAGs by scanning dags/{team}/{name}/dag.ts convention
 * @satisfies FR-003 — Dynamically import discovered DAG modules with SHA cache-busting
 * LIMITATION: Git operations have individual timeouts, but the sync cycle has no
 * enclosing deadline and therefore does not yet satisfy NFR-003's poll interval + 5s bound.
 * @satisfies NFR-010 — Failing DAG import MUST NOT affect other registered DAGs
 */

import { match } from "ts-pattern";
import { ok } from "@fuguejs/framework";
import type { Result, GitSha } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { Registry } from "../domain/registry.js";
import { freeze } from "../domain/registry.js";
import type { GitPort, ModuleLoaderPort, Clock, BulkLoadResult } from "../ports.js";
import { loadResultToRegisteredDag } from "../domain/dag-factory.js";
import type { HostTimeoutDefaults } from "../domain/dag-factory.js";

/** `previousSha` is the last known-good SHA, `null` before any successful sync. */
type SyncResult =
  | { readonly kind: "no-change"; readonly currentSha: GitSha }
  | { readonly kind: "updated"; readonly newSha: GitSha; readonly registry: Registry; readonly errors: readonly { readonly path: string; readonly error: HostError }[] }
  | { readonly kind: "error"; readonly previousSha: GitSha | null; readonly syncError: HostError }
  | { readonly kind: "skipped"; readonly previousSha: GitSha | null; readonly reason: "already-in-progress" };

export interface SyncConfig {
  readonly repoPath: string;
  readonly repoUrl: string;
  readonly branch: string;
  readonly pollIntervalMs: number;
  readonly isLocalMode: boolean;
  readonly hostTimeoutDefaults?: HostTimeoutDefaults;
}

export type SyncLogger = import("../ports.js").LogPort;

type OnSyncStarted = () => void;

type OnSyncComplete = (registry: Registry, sha: GitSha) => void;

type OnSyncNoChange = (sha: GitSha) => void;

type OnSyncError = (error: HostError) => void;

export interface SyncLoopHandle {
  readonly stop: () => void;
  readonly triggerSync: () => Promise<SyncResult>;
}

/**
 * Load every DAG at `sha`, isolating per-DAG failures, and freeze the registry.
 * Shared by boot and steady-state sync so both agree on what "loaded" means.
 * `label` keeps the two completion log lines distinct for operators.
 */
const loadRegistryAt = async (
  sha: GitSha,
  label: string,
  deps: {
    readonly loader: ModuleLoaderPort;
    readonly config: SyncConfig;
    readonly clock: Clock;
    readonly logger: SyncLogger;
  },
): Promise<{
  readonly registry: Registry;
  readonly errors: BulkLoadResult["errors"];
}> => {
  const { loader, config, clock, logger } = deps;
  const bulkResult = await loader.loadAll(config.repoPath, sha);

  for (const loadError of bulkResult.errors) {
    logger.warn(`DAG load failed (isolated): ${loadError.path}`, { error: loadError.error });
  }

  const now = clock();
  const registeredDags = bulkResult.loaded.map((lr) =>
    loadResultToRegisteredDag(lr, sha, now, config.hostTimeoutDefaults),
  );
  const registry = freeze(registeredDags, sha, now);

  logger.info(`${label}: ${bulkResult.loaded.length} DAGs loaded`, {
    sha,
    loaded: bulkResult.loaded.length,
    errors: bulkResult.errors.length,
  });

  return { registry, errors: bulkResult.errors };
};

/** Skipped in local mode and on first sync. */
const installIfLockfileChanged = async (
  git: GitPort,
  config: SyncConfig,
  lastSha: GitSha | null,
  currentSha: GitSha,
  logger: SyncLogger,
): Promise<Result<void, HostError>> => {
  if (config.isLocalMode || lastSha === null) return ok(undefined);
  const install = async (failure: string): Promise<Result<void, HostError>> => {
    const installResult = await git.install(config.repoPath);
    if (!installResult.ok) logger.error(failure, { error: installResult.error });
    return installResult;
  };
  const lockResult = await git.hasLockfileChanged(config.repoPath, lastSha, currentSha);
  if (!lockResult.ok) {
    // Skipping could cause "Cannot find module" errors for new dependencies.
    logger.warn("Failed to check lockfile changes — running bun install defensively", {
      error: lockResult.error,
      fromSha: lastSha,
      toSha: currentSha,
    });
    return install("bun install failed (defensive)");
  }
  if (!lockResult.value) return ok(undefined);
  logger.info("lockfile changed, running bun install");
  return install("bun install failed");
};

/** Pull first in remote mode after the initial sync, so rev-parse reflects remote state. */
const pullAndReadSha = async (
  git: GitPort,
  config: SyncConfig,
  lastSha: GitSha | null,
  logger: SyncLogger,
): Promise<Result<GitSha, HostError>> => {
  if (!config.isLocalMode && lastSha !== null) {
    const pullResult = await git.pull(config.repoPath);
    if (!pullResult.ok) {
      logger.warn("Git pull failed, existing DAGs remain active", {
        error: pullResult.error,
      });
      return pullResult;
    }
  }

  const shaResult = await git.currentSha(config.repoPath);
  if (!shaResult.ok) {
    logger.warn("Failed to get current SHA, will retry next interval", {
      error: shaResult.error,
    });
  }
  return shaResult;
};

/** One sync cycle, without timer management. */
export const executeSyncCycle = async (
  git: GitPort,
  loader: ModuleLoaderPort,
  config: SyncConfig,
  lastSha: GitSha | null,
  logger: SyncLogger,
  clock: Clock = Date.now,
): Promise<SyncResult> => {
  const current = await pullAndReadSha(git, config, lastSha, logger);
  if (!current.ok) {
    return { kind: "error", previousSha: lastSha, syncError: current.error };
  }
  const currentSha = current.value;

  if (currentSha === lastSha) {
    return { kind: "no-change", currentSha };
  }

  const installed = await installIfLockfileChanged(git, config, lastSha, currentSha, logger);
  if (!installed.ok) {
    return { kind: "error", previousSha: lastSha, syncError: installed.error };
  }

  const { registry, errors } = await loadRegistryAt(currentSha, "Sync complete", {
    loader,
    config,
    clock,
    logger,
  });

  return {
    kind: "updated",
    newSha: currentSha,
    registry,
    errors,
  };
};

interface CycleResultCallbacks {
  readonly onComplete: OnSyncComplete;
  readonly onNoChange: OnSyncNoChange;
  readonly onError: OnSyncError;
}

/**
 * Notify the matching callback and return the SHA to track next. Callbacks run
 * before the SHA advances, so a throwing callback makes the next cycle retry.
 */
const notifyCycleResult = (
  result: SyncResult,
  callbacks: CycleResultCallbacks,
  lastSha: GitSha | null,
): GitSha | null =>
  match(result)
    .with({ kind: "updated" }, (updated) => {
      callbacks.onComplete(updated.registry, updated.newSha);
      return updated.newSha;
    })
    .with({ kind: "no-change" }, (unchanged) => {
      callbacks.onNoChange(unchanged.currentSha);
      return unchanged.currentSha;
    })
    .with({ kind: "error" }, (failed) => {
      callbacks.onError(failed.syncError);
      return lastSha;
    })
    .with({ kind: "skipped" }, () => {
      // Unreachable: produced by doSync's re-entrancy guard; the in-progress
      // cycle owns the callbacks, so firing one here would double-report.
      return lastSha;
    })
    .exhaustive();

/**
 * Without this, an unexpected throw leaves the host stuck in the syncing phase.
 * Every port answers a Result, so a throw is a broken port or callback contract,
 * never a git failure.
 */
const recoverFromUnexpectedThrow = (
  e: unknown,
  onError: OnSyncError,
  lastSha: GitSha | null,
  logger: SyncLogger,
): SyncResult => {
  const errMsg = e instanceof Error ? e.message : String(e);
  logger.error("Unexpected error in sync cycle", { error: errMsg });
  const syncError = internalInvariantViolated(`Unexpected error in sync cycle: ${errMsg}`, {});
  try {
    onError(syncError);
  } catch (callbackErr) {
    logger.error("onError callback threw", {
      error: callbackErr instanceof Error ? callbackErr.message : String(callbackErr),
    });
  }
  return {
    kind: "error",
    previousSha: lastSha,
    syncError,
  };
};

export const startSyncLoop = (
  git: GitPort,
  loader: ModuleLoaderPort,
  config: SyncConfig,
  logger: SyncLogger,
  onStarted: OnSyncStarted,
  onComplete: OnSyncComplete,
  onNoChange: OnSyncNoChange,
  onError: OnSyncError,
  initialSha: GitSha | null = null,
  clock: Clock = Date.now,
): SyncLoopHandle => {
  let lastSha: GitSha | null = initialSha;
  let running = false;

  const doSync = async (): Promise<SyncResult> => {
    if (running) {
      return { kind: "skipped", previousSha: lastSha, reason: "already-in-progress" };
    }

    running = true;
    try {
      onStarted();
      const result = await executeSyncCycle(git, loader, config, lastSha, logger, clock);
      lastSha = notifyCycleResult(result, { onComplete, onNoChange, onError }, lastSha);
      return result;
    } catch (e) {
      return recoverFromUnexpectedThrow(e, onError, lastSha, logger);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    doSync().catch((e) => {
      logger.error("Unhandled error in sync loop", {
        error: e instanceof Error ? e.message : String(e),
      });
    });
  }, config.pollIntervalMs);

  return {
    // `clearInterval` is idempotent, so a repeated `stop()` stays a no-op.
    stop: () => clearInterval(timer),
    triggerSync: doSync,
  };
};

export const initialSync = async (
  git: GitPort,
  loader: ModuleLoaderPort,
  config: SyncConfig,
  logger: SyncLogger,
  clock: Clock = Date.now,
): Promise<Result<{ registry: Registry; sha: GitSha }, HostError>> => {
  if (!config.isLocalMode) {
    const cloneResult = await git.clone(config.repoUrl, config.repoPath, {
      branch: config.branch,
      depth: 1,
    });
    if (!cloneResult.ok) {
      return cloneResult;
    }

    // A fresh clone has no node_modules: without install every dag.ts with a
    // dependency fails to import and the host boots with 0 DAGs. Fail closed.
    logger.info("Installing DAG repo dependencies (initial clone)...");
    const installResult = await git.install(config.repoPath);
    if (!installResult.ok) {
      return installResult;
    }
  }

  const shaResult = await git.currentSha(config.repoPath);
  if (!shaResult.ok) {
    return shaResult;
  }

  const sha = shaResult.value;

  const { registry } = await loadRegistryAt(sha, "Initial sync complete", {
    loader,
    config,
    clock,
    logger,
  });

  return ok({ registry, sha });
};
