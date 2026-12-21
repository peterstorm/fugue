/**
 * HostState — the host lifecycle ADT. Transitions are pure; an invalid one
 * returns a TransitionError.
 *
 * @satisfies FR-001 — Supports sync cycle states (syncing → ready)
 * @satisfies NFR-012 — Sync failures transition to degraded, not crash; existing DAGs preserved
 */

import { match } from "ts-pattern";
import type { Result, GitSha } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { Registry } from "./registry.js";

export interface TransitionError {
  readonly kind: "invalid-transition";
  readonly from: HostState["phase"] | `degraded:${DegradedReason}`;
  readonly to: HostState["phase"];
  readonly message: string;
}

export const invalidTransition = (from: HostState["phase"] | `degraded:${DegradedReason}`, to: HostState["phase"]): TransitionError => ({
  kind: "invalid-transition",
  from,
  to,
  message: `Invalid state transition: cannot move from "${from}" to "${to}"`,
});

export type DegradedReason = "redis-disconnected" | "sync-failed" | "no-dags-loaded";

/** "Never synced" is `booting`, which has no sha; every later state carries a real GitSha. */
export type HostState =
  | { readonly phase: "booting"; readonly startedAt: number }
  | { readonly phase: "syncing"; readonly registry: Registry; readonly syncStartedAt: number; readonly lastSyncSha: GitSha; readonly lastSuccessfulSyncAt: number }
  | { readonly phase: "ready"; readonly registry: Registry; readonly lastSyncAt: number; readonly lastSyncSha: GitSha }
  | { readonly phase: "degraded"; readonly registry: Registry; readonly reason: DegradedReason; readonly since: number; readonly lastSyncSha: GitSha; readonly lastSyncAt: number }
  | { readonly phase: "draining"; readonly registry: Registry; readonly drainStartedAt: number; readonly inflightCount: number }
  | { readonly phase: "stopped" };

export const booting = (now: number): HostState => ({
  phase: "booting",
  startedAt: now,
});

/** Initial sync done. Valid from: booting */
export const bootComplete = (
  state: HostState,
  registry: Registry,
  sha: GitSha,
  now: number,
): Result<HostState, TransitionError> => {
  if (state.phase !== "booting") {
    return err(invalidTransition(state.phase, "ready"));
  }
  return ok({
    phase: "ready" as const,
    registry,
    lastSyncAt: now,
    lastSyncSha: sha,
  });
};

/** Valid from: ready, degraded */
export const syncStarted = (
  state: HostState,
  now: number,
): Result<HostState, TransitionError> =>
  match(state)
    .with({ phase: "ready" }, { phase: "degraded" }, (s) =>
      ok({
        phase: "syncing" as const,
        registry: s.registry,
        syncStartedAt: now,
        lastSyncSha: s.lastSyncSha,
        lastSuccessfulSyncAt: s.lastSyncAt,
      }),
    )
    .with({ phase: "booting" }, { phase: "syncing" }, { phase: "draining" }, { phase: "stopped" }, (s) =>
      err(invalidTransition(s.phase, "syncing")),
    )
    .exhaustive();

/** Valid from: syncing */
export const syncCompleted = (
  state: HostState,
  registry: Registry,
  sha: GitSha,
  now: number,
): Result<HostState, TransitionError> => {
  if (state.phase !== "syncing") {
    return err(invalidTransition(state.phase, "ready"));
  }
  return ok({
    phase: "ready" as const,
    registry,
    lastSyncAt: now,
    lastSyncSha: sha,
  });
};

/** Valid from: syncing. Preserves the existing registry (NFR-012). */
export const syncFailed = (
  state: HostState,
  now: number,
): Result<HostState, TransitionError> => {
  if (state.phase !== "syncing") {
    return err(invalidTransition(state.phase, "degraded"));
  }
  return ok({
    phase: "degraded" as const,
    registry: state.registry,
    reason: "sync-failed" as const,
    since: now,
    lastSyncSha: state.lastSyncSha,
    lastSyncAt: state.lastSuccessfulSyncAt,
  });
};

/** Valid from: ready, degraded, syncing */
export const beginDrain = (
  state: HostState,
  inflightCount: number,
  now: number,
): Result<HostState, TransitionError> =>
  match(state)
    .with({ phase: "ready" }, { phase: "degraded" }, { phase: "syncing" }, (s) => ok({
      phase: "draining" as const,
      registry: s.registry,
      drainStartedAt: now,
      inflightCount,
    }))
    .with({ phase: "booting" }, { phase: "draining" }, { phase: "stopped" }, (s) =>
      err(invalidTransition(s.phase, "draining")),
    )
    .exhaustive();

/** Valid from: draining */
export const drainComplete = (
  state: HostState,
): Result<HostState, TransitionError> => {
  if (state.phase !== "draining") {
    return err(invalidTransition(state.phase, "stopped"));
  }
  return ok({ phase: "stopped" as const });
};

/** Valid from: ready, syncing */
export const redisDied = (
  state: HostState,
  now: number,
): Result<HostState, TransitionError> =>
  match(state)
    .with({ phase: "ready" }, (s) =>
      ok({
        phase: "degraded" as const,
        registry: s.registry,
        reason: "redis-disconnected" as const,
        since: now,
        lastSyncSha: s.lastSyncSha,
        lastSyncAt: s.lastSyncAt,
      }),
    )
    .with({ phase: "syncing" }, (s) =>
      ok({
        phase: "degraded" as const,
        registry: s.registry,
        reason: "redis-disconnected" as const,
        since: now,
        lastSyncSha: s.lastSyncSha,
        lastSyncAt: s.lastSuccessfulSyncAt,
      }),
    )
    .with({ phase: "booting" }, { phase: "degraded" }, { phase: "draining" }, { phase: "stopped" }, (s) =>
      err(invalidTransition(s.phase, "degraded")),
    )
    .exhaustive();

/**
 * Valid from: degraded with reason redis-disconnected. Restores lastSyncSha and
 * lastSyncAt from the degraded state, so no resync is forced.
 */
export const redisRecovered = (
  state: HostState,
): Result<HostState, TransitionError> => {
  if (state.phase !== "degraded") {
    return err(invalidTransition(state.phase, "ready"));
  }
  if (state.reason !== "redis-disconnected") {
    return err(invalidTransition(`degraded:${state.reason}`, "ready"));
  }
  return ok({
    phase: "ready" as const,
    registry: state.registry,
    lastSyncAt: state.lastSyncAt,
    lastSyncSha: state.lastSyncSha,
  });
};

export const getRegistry = (state: HostState): Registry | undefined =>
  match(state)
    .with({ phase: "booting" }, { phase: "stopped" }, () => undefined)
    .with({ phase: "ready" }, { phase: "syncing" }, { phase: "degraded" }, { phase: "draining" }, (s) => s.registry)
    .exhaustive();

/** The registry a request is served from: present exactly when the host can serve. */
export const servingRegistry = (state: HostState): Registry | undefined =>
  match(state)
    .with({ phase: "ready" }, { phase: "degraded" }, { phase: "syncing" }, (s) => s.registry)
    .with({ phase: "booting" }, { phase: "draining" }, { phase: "stopped" }, () => undefined)
    .exhaustive();

export const canServeRequests = (state: HostState): boolean => servingRegistry(state) !== undefined;
