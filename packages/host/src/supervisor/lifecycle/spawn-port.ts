/**
 * Worker process ports between the pure lifecycle ADT (`worker-lifecycle.ts`) and
 * the OS; the Bun implementation is `bun-spawn-adapter.ts`. Failures return
 * `Result`, never throw; `isAlive` is a best-effort boolean.
 */

import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { TenantId, SecretsRef } from "../../domain/tenant.js";

/**
 * The supervisor forwards the secrets reference, never the secret (multi-tenant
 * spec FR-005/FR-006); the worker dereferences it in its own process.
 */
export interface WorkerSpawnSpec {
  readonly tenant: TenantId;
  readonly secretsRef: SecretsRef;
  /** Absolute path to the worker entrypoint (worker-main.ts). */
  readonly workerEntry: string;
  /** The UDS socket the worker will bind (`workerSocketPath(udsDir, tenant)`). */
  readonly udsPath: string;
  /** Per-worker V8 heap cap (MB) as `--max-old-space-size`, so a runaway tenant OOMs alone (AD-9). */
  readonly heapCapMb?: number | undefined;
  /** Merged into the child env; the adapter always also sets TENANT_ID, FUGUE_SECRETS_REF, WORKER_UDS_DIR. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface WorkerHandle {
  readonly pid: number;
  /** Resolves with the exit code (null for a signal kill); drives `crash` / `drainComplete`. */
  readonly exited: Promise<number | null>;
}

/** The only seam that creates a worker process. */
export interface SpawnPort {
  readonly spawn: (spec: WorkerSpawnSpec) => Promise<Result<WorkerHandle, HostError>>;
}


export interface ProcManagePort {
  /** Send a signal to the process. Idempotent: a dead pid resolves ok. */
  readonly signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => Promise<Result<void, HostError>>;
  /** Best-effort liveness via signal 0. */
  readonly isAlive: (pid: number) => Promise<boolean>;
}

export interface EnsuredWorker {
  readonly udsPath: string;
}

/**
 * The supervisor's only lifecycle seam: all policy (lazy spawn, idle-evict,
 * drain, crash-restart, re-adoption) is owned behind it.
 */
export interface WorkerLifecyclePort {
  /**
   * Lazy-spawns on first request (AD-7, multi-tenant spec NFR-003). Fail-closed
   * `worker-unavailable(tenant)` (AD-8), including while the previous worker is
   * still draining: it holds the tenant's one socket until it exits (multi-tenant
   * spec FR-004/FR-017).
   */
  readonly ensureWorker: (tenant: TenantId) => Promise<Result<EnsuredWorker, HostError>>;
  /** live → draining → stop (multi-tenant spec FR-017). */
  readonly drain: (tenant: TenantId) => Promise<Result<void, HostError>>;
  /** Stop at once and reclaim the slot (multi-tenant spec FR-029). */
  readonly evict: (tenant: TenantId) => Promise<Result<void, HostError>>;
  /** Restart only this tenant's worker (AD-8, multi-tenant spec FR-015). `exitCode` is null for a signal kill / OOM. */
  readonly onCrash: (tenant: TenantId, exitCode: number | null) => Promise<Result<void, HostError>>;
  /** On supervisor restart: re-adopt still-live workers and prune dead entries (multi-tenant spec SC-006, FR-019/FR-020). */
  readonly reconcileReadopt: () => Promise<Result<{ readonly adopted: readonly TenantId[]; readonly pruned: readonly TenantId[] }, HostError>>;
  /** Workers occupying a slot (spawning/live/draining): the sole live-worker bound (multi-tenant spec FR-033). */
  readonly liveWorkerCount: () => number;
  /**
   * Drain every worker that had no request for the idle time and whose tenant has
   * no run with work, respecting eager-pin (AD-7, multi-tenant spec FR-017,
   * ADR-0135). The binary owns the timer.
   */
  readonly idleEvictSweep: () => Promise<readonly TenantId[]>;
  /**
   * Crash detection for re-adopted workers, which have no `handle.exited` watcher
   * (multi-tenant spec FR-014/FR-015, SC-006). The same tick hard-stops any
   * draining worker past its kill deadline, so a stuck drain cannot block the
   * tenant's replacement forever. Returns the tenants it finalised.
   */
  readonly livenessSweep: () => Promise<readonly TenantId[]>;
  /**
   * Start a worker for every tenant that needs one without a request: it is
   * eager-pinned, or has a run with work (ADR-0135). Otherwise such a run would
   * wait for the tenant's next request, for example after a new pod. Starts
   * nothing until `reconcileReadopt` has succeeded: it would put a second worker
   * beside a surviving one. Returns the tenants it started.
   */
  readonly startNeededWorkers: () => Promise<readonly TenantId[]>;
  /**
   * The supervisor is stopping; irreversible. From here no worker is started or
   * restarted: one started now would miss the thin-init's drain signal and hold
   * the pod open. A request for a live worker is still served, any other is
   * `worker-unavailable`, and a worker's exit is the end of its drain, not a crash.
   */
  readonly stopSpawning: () => void;
}

/** `process.env` has optional values; `Bun.spawn` wants a total string record. */
export const cleanEnvRecord = (
  source: Record<string, string | undefined>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
};
