/**
 * WorkerState: the pure lifecycle ADT for one tenant's worker (mirrors
 * `domain/host-state.ts`). Transitions take `now` and return `Result`; illegal
 * ones are an `invalid-worker-transition` error, never a throw or a silent no-op.
 *
 *   (none) --requestWorker--> spawning --workerLive--> live
 *   live --idleEvict--> evicted          (not when eager-pinned, AD-7)
 *   live --beginDrain--> draining --drainComplete--> evicted (multi-tenant spec FR-017)
 *   live | draining --crash--> crashed
 *
 * A crashed worker is restarted by the manager through a fresh `requestWorker`,
 * so the live-worker admission check runs first.
 *
 * @satisfies multi-tenant spec FR-014 — spawn / crash-detect+restart / drain transitions modelled.
 * @satisfies multi-tenant spec FR-015 — crash→restart is per-worker; nothing here references other tenants.
 * @satisfies multi-tenant spec FR-017 — drain (live→draining→evicted) lets in-flight work finish first.
 * @satisfies AD-7   — lazy spawn (requestWorker→spawning→live); idle-evict honours eager-pin.
 * @satisfies AD-9   — OOM is just a `crash`; containment is structural (per-worker ADT).
 */

import { match, P } from "ts-pattern";
import type { Result } from "@fuguejs/framework";
import { ok, err } from "@fuguejs/framework";
import type { TenantId } from "../../domain/tenant.js";

interface WorkerTransitionError {
  readonly kind: "invalid-worker-transition";
  readonly tenant: TenantId;
  readonly from: WorkerPhase | "none";
  readonly to: WorkerPhase;
  readonly message: string;
}

export type WorkerPhase = WorkerState["phase"];

const invalidWorkerTransition = (
  tenant: TenantId,
  from: WorkerPhase | "none",
  to: WorkerPhase,
): WorkerTransitionError => ({
  kind: "invalid-worker-transition",
  tenant,
  from,
  to,
  message: `Invalid worker transition for tenant "${tenant}": cannot move from "${from}" to "${to}"`,
});

/**
 * `eagerPin` (AD-7: never idle-evicted) rides on every state so legality needs no
 * lookup. `udsPath` exists only where a socket does (`live`, `draining`).
 */
export type WorkerState =
  | { readonly phase: "spawning"; readonly tenant: TenantId; readonly eagerPin: boolean; readonly requestedAt: number }
  | { readonly phase: "live"; readonly tenant: TenantId; readonly eagerPin: boolean; readonly pid: number; readonly udsPath: string; readonly startedAt: number; readonly lastActivityAt: number }
  | { readonly phase: "draining"; readonly tenant: TenantId; readonly eagerPin: boolean; readonly pid: number; readonly udsPath: string; readonly drainStartedAt: number }
  | { readonly phase: "crashed"; readonly tenant: TenantId; readonly eagerPin: boolean; readonly crashedAt: number; readonly exitCode: number | null }
  | { readonly phase: "evicted"; readonly tenant: TenantId; readonly eagerPin: boolean; readonly evictedAt: number };

/** The only state a slot reservation may hold. */
export type SpawningState = Extract<WorkerState, { readonly phase: "spawning" }>;

/** Lazy spawn (AD-7). A constructor: "no worker" is the absence of a table entry. */
export const requestWorker = (tenant: TenantId, eagerPin: boolean, now: number): SpawningState => ({
  phase: "spawning",
  tenant,
  eagerPin,
  requestedAt: now,
});

export const workerLive = (
  state: WorkerState,
  pid: number,
  udsPath: string,
  now: number,
): Result<WorkerState, WorkerTransitionError> => {
  if (state.phase !== "spawning") {
    return err(invalidWorkerTransition(state.tenant, state.phase, "live"));
  }
  return ok({
    phase: "live",
    tenant: state.tenant,
    eagerPin: state.eagerPin,
    pid,
    udsPath,
    startedAt: now,
    lastActivityAt: now,
  });
};

/** Re-adoption after a supervisor restart (multi-tenant spec SC-006, FR-019/FR-020). */
export const adoptLive = (
  tenant: TenantId,
  eagerPin: boolean,
  pid: number,
  udsPath: string,
  startedAt: number,
  now: number,
): WorkerState => ({
  phase: "live",
  tenant,
  eagerPin,
  pid,
  udsPath,
  startedAt,
  lastActivityAt: now,
});

/**
 * Re-adoption of a worker persisted as draining (multi-tenant spec FR-017): it
 * must stay `draining` so no new work is routed to it, while its slot stays
 * counted until the liveness sweep lands `drainComplete`.
 */
export const adoptDraining = (
  tenant: TenantId,
  eagerPin: boolean,
  pid: number,
  udsPath: string,
  drainStartedAt: number,
): WorkerState => ({
  phase: "draining",
  tenant,
  eagerPin,
  pid,
  udsPath,
  drainStartedAt,
});

/** Refresh the idle clock, so idle-evict measures from the last request. */
export const touch = (
  state: WorkerState,
  now: number,
): Result<WorkerState, WorkerTransitionError> => {
  if (state.phase !== "live") {
    return err(invalidWorkerTransition(state.tenant, state.phase, "live"));
  }
  return ok({ ...state, lastActivityAt: now });
};

/** Idle-evict (AD-7). Valid only from live, unpinned, and idle for at least `idleTtlMs`. */
export const idleEvict = (
  state: WorkerState,
  idleTtlMs: number,
  now: number,
): Result<WorkerState, WorkerTransitionError> => {
  if (state.phase !== "live") {
    return err(invalidWorkerTransition(state.tenant, state.phase, "evicted"));
  }
  if (state.eagerPin) {
    return err(invalidWorkerTransition(state.tenant, "live", "evicted"));
  }
  if (now - state.lastActivityAt < idleTtlMs) {
    return err(invalidWorkerTransition(state.tenant, "live", "evicted"));
  }
  return ok({ phase: "evicted", tenant: state.tenant, eagerPin: state.eagerPin, evictedAt: now });
};

/** Mirrors `idleEvict`'s gate without producing an error. */
export const isIdleEvictable = (state: WorkerState, idleTtlMs: number, now: number): boolean =>
  state.phase === "live" && !state.eagerPin && now - state.lastActivityAt >= idleTtlMs;

/** Graceful drain (AD-7, multi-tenant spec FR-017): no new work; in-flight runs finish. */
export const beginDrain = (
  state: WorkerState,
  now: number,
): Result<Extract<WorkerState, { readonly phase: "draining" }>, WorkerTransitionError> => {
  if (state.phase !== "live") {
    return err(invalidWorkerTransition(state.tenant, state.phase, "draining"));
  }
  return ok({
    phase: "draining",
    tenant: state.tenant,
    eagerPin: state.eagerPin,
    pid: state.pid,
    udsPath: state.udsPath,
    drainStartedAt: now,
  });
};

export const drainComplete = (
  state: WorkerState,
  now: number,
): Result<WorkerState, WorkerTransitionError> => {
  if (state.phase !== "draining") {
    return err(invalidWorkerTransition(state.tenant, state.phase, "evicted"));
  }
  return ok({ phase: "evicted", tenant: state.tenant, eagerPin: state.eagerPin, evictedAt: now });
};

/** Includes OOM (AD-8/AD-9, multi-tenant spec FR-014/FR-015). `exitCode` is null for a signal kill. */
export const crash = (
  state: WorkerState,
  exitCode: number | null,
  now: number,
): Result<WorkerState, WorkerTransitionError> =>
  match<WorkerState, Result<WorkerState, WorkerTransitionError>>(state)
    .with(
      { phase: P.union("live", "draining") },
      (s) => ok({ phase: "crashed", tenant: s.tenant, eagerPin: s.eagerPin, crashedAt: now, exitCode }),
    )
    .with({ phase: "spawning" }, (s) => err(invalidWorkerTransition(s.tenant, s.phase, "crashed")))
    .with({ phase: "crashed" }, (s) => err(invalidWorkerTransition(s.tenant, s.phase, "crashed")))
    .with({ phase: "evicted" }, (s) => err(invalidWorkerTransition(s.tenant, s.phase, "crashed")))
    .exhaustive();

/** `draining` is false: drain stops new routing (multi-tenant spec FR-017). */
export const canServe = (state: WorkerState): boolean => state.phase === "live";

/** Counts against `SUPERVISOR_MAX_LIVE_WORKERS`: a process exists or a spawn is committed. */
export const occupiesSlot = (state: WorkerState): boolean =>
  state.phase === "spawning" || state.phase === "live" || state.phase === "draining";

/** The worker process still runs and owns the tenant's socket. */
export type ProcessState = Extract<WorkerState, { readonly phase: "live" | "draining" }>;

export const holdsProcess = (state: WorkerState): state is ProcessState =>
  state.phase === "live" || state.phase === "draining";
