/**
 * Host state-machine transitions for sync loop events, wired by host.ts.
 * Sync events are ignored once shutdown (draining/stopped) has begun, and a
 * failed transition is logged, never thrown.
 */

import type { DagId, GitSha } from "@fuguejs/framework";
import type { Registry } from "../domain/registry.js";
import type { HostState } from "../domain/host-state.js";
import { syncStarted, syncCompleted, syncFailed, getRegistry } from "../domain/host-state.js";
import type { CircuitState } from "../domain/circuit-breaker.js";
import { forceReset } from "../domain/circuit-breaker.js";
import { diffDags, diffSummary } from "../domain/dag-diff.js";
import type { HostError } from "../domain/host-error.js";
import type { ConcurrencyState } from "../domain/concurrency.js";
import { reconcileDagLimits } from "../domain/concurrency.js";
import type { LogPort } from "../ports.js";

interface SyncCallbackDeps {
  readonly getState: () => HostState;
  readonly setState: (s: HostState) => void;
  readonly getCircuitBreakers: () => Map<DagId, CircuitState>;
  readonly getConcurrency: () => ConcurrencyState;
  readonly setConcurrency: (s: ConcurrencyState) => void;
  readonly logger: LogPort;
  readonly clock: () => number;
}

interface SyncCallbacks {
  readonly onStarted: () => void;
  readonly onComplete: (registry: Registry, sha: GitSha) => void;
  readonly onNoChange: (sha: GitSha) => void;
  readonly onError: (error: HostError) => void;
}

const isShuttingDown = (deps: SyncCallbackDeps): boolean => {
  const phase = deps.getState().phase;
  return phase === "draining" || phase === "stopped";
};

const dagSnapshot = (registry: Registry) =>
  Array.from(registry.dags.values()).map(d => ({ id: d.id, path: d.modulePath, sha: d.sha }));

const handleSyncStarted = (deps: SyncCallbackDeps): void => {
  const { getState, setState, logger, clock } = deps;
  if (isShuttingDown(deps)) {
    logger.info("Ignoring sync start — host is shutting down", { phase: getState().phase });
    return;
  }
  const result = syncStarted(getState(), clock());
  if (result.ok) {
    setState(result.value);
  } else {
    logger.warn("syncStarted transition failed", {
      currentPhase: getState().phase,
      error: result.error.message,
    });
  }
};

/** Drop breakers for removed DAGs and force-reset those of current DAGs (FR-092). */
const refreshCircuitBreakers = (deps: SyncCallbackDeps, newRegistry: Registry): void => {
  const circuitBreakers = deps.getCircuitBreakers();
  const currentDagIds = new Set(newRegistry.dags.keys());
  for (const dagId of circuitBreakers.keys()) {
    if (!currentDagIds.has(dagId)) {
      circuitBreakers.delete(dagId);
    }
  }
  const now = deps.clock();
  for (const dagId of currentDagIds) {
    circuitBreakers.set(dagId, forceReset(now));
  }
};

const warnUnknownTeams = (logger: LogPort, registry: Registry): void => {
  for (const dag of registry.dags.values()) {
    if (dag.team === "unknown") {
      logger.warn(`DAG '${dag.id}' has team 'unknown' — path does not follow dags/{team}/{name}/dag.ts convention`, {
        dagId: dag.id,
        route: dag.route,
      });
    }
  }
};

const applyRegistryUpdate = (
  deps: SyncCallbackDeps,
  prevDags: ReturnType<typeof dagSnapshot>,
  newRegistry: Registry,
  newSha: GitSha,
): void => {
  const { getConcurrency, setConcurrency, logger } = deps;

  refreshCircuitBreakers(deps, newRegistry);

  // FR-051: preserves in-flight counts for surviving DAGs; drops removed ones unless still busy.
  setConcurrency(
    reconcileDagLimits(
      getConcurrency(),
      Array.from(newRegistry.dags.values(), (d) => ({ dagId: d.id, max: d.config.maxConcurrency })),
    ),
  );

  const diff = diffDags(prevDags, dagSnapshot(newRegistry));

  logger.info("Registry updated via sync", {
    dagCount: newRegistry.dags.size,
    sha: newSha,
    diff: diffSummary(diff),
  });

  warnUnknownTeams(logger, newRegistry);
};

const handleSyncComplete = (deps: SyncCallbackDeps, newRegistry: Registry, newSha: GitSha): void => {
  const { getState, setState, logger, clock } = deps;
  if (isShuttingDown(deps)) {
    logger.info("Ignoring sync completion — host is shutting down", { phase: getState().phase });
    return;
  }

  // Captured before the transition so the diff is against the old registry.
  const prevRegistry = getRegistry(getState());
  const prevDags = prevRegistry ? dagSnapshot(prevRegistry) : [];

  const result = syncCompleted(getState(), newRegistry, newSha, clock());
  if (result.ok) {
    setState(result.value);
    applyRegistryUpdate(deps, prevDags, newRegistry, newSha);
  } else {
    logger.warn("syncCompleted transition failed — registry NOT updated, circuit breakers unchanged", {
      currentPhase: getState().phase,
      error: result.error.message,
    });
  }
};

const handleSyncNoChange = (deps: SyncCallbackDeps, unchangedSha: GitSha): void => {
  const { getState, setState, logger, clock } = deps;
  if (isShuttingDown(deps)) return;
  const state = getState();
  const currentRegistry = getRegistry(state);
  if (!currentRegistry) {
    logger.error("syncCompleted (no-change) invariant violated — current state has no registry", {
      currentPhase: state.phase,
      sha: unchangedSha,
    });
    return;
  }
  const result = syncCompleted(state, currentRegistry, unchangedSha, clock());
  if (result.ok) {
    setState(result.value);
  } else {
    logger.warn("syncCompleted (no-change) transition failed", {
      currentPhase: getState().phase,
      error: result.error.message,
    });
  }
};

const handleSyncError = (deps: SyncCallbackDeps, error: HostError): void => {
  const { getState, setState, logger, clock } = deps;
  if (isShuttingDown(deps)) {
    logger.info("Ignoring sync error — host is shutting down", { phase: getState().phase });
    return;
  }

  const result = syncFailed(getState(), clock());
  if (result.ok) {
    setState(result.value);
  } else {
    logger.warn("syncFailed transition failed — state machine violation", {
      currentPhase: getState().phase,
      error: result.error.message,
    });
  }
  logger.warn("Sync error — existing DAGs remain active", { error });
};

export const createSyncCallbacks = (deps: SyncCallbackDeps): SyncCallbacks => ({
  onStarted: () => handleSyncStarted(deps),
  onComplete: (newRegistry, newSha) => handleSyncComplete(deps, newRegistry, newSha),
  onNoChange: (unchangedSha) => handleSyncNoChange(deps, unchangedSha),
  onError: (error) => handleSyncError(deps, error),
});
