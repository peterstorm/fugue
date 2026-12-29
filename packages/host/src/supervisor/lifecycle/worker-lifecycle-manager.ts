/**
 * Worker lifecycle manager: the shell composing the pure ADT
 * (`worker-lifecycle.ts`), the pure decisions (`worker-lifecycle-decisions.ts`),
 * the spawn/proc ports, the Redis `WorkerRegistry`, a UDS probe and the tenant
 * registry into the `WorkerLifecyclePort` (multi-tenant spec FR-014/015/019/020,
 * SC-006). It performs only the I/O and threads pure states through the
 * `WorkerTable`; every transition takes the injected clock.
 *
 * Fail-closed and contained: any failure for one tenant is that tenant's
 * `worker-unavailable` and never touches another entry (FR-015, AD-8). The socket
 * path derives from the `TenantId` alone (FR-004), and only the secrets
 * reference is forwarded (FR-005).
 */

import { match } from "ts-pattern";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { workerUnavailable, formatHostError } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import type { TenantId, SecretsRef } from "../../domain/tenant.js";
import type { LogPort } from "../../ports.js";
import { workerSocketPath } from "../../domain/config.js";
import * as lifecycleAdt from "./worker-lifecycle.js";
import type { WorkerState } from "./worker-lifecycle.js";
import {
  drainOverdue,
  decideCrashRestart,
  workerRecordOf,
  adoptedState,
  stopPlan,
  composeSpawnEnv,
} from "./worker-lifecycle-decisions.js";
import type { SignalStep, StopReason, SpawnEnvSources } from "./worker-lifecycle-decisions.js";
import { createWorkerTable } from "./worker-table.js";
import type { WorkerTable } from "./worker-table.js";
import { singleFlight, skipIfRunning } from "./single-flight.js";
import type { SingleFlight, SkipIfRunning } from "./single-flight.js";
import type { AppliedAclCredential } from "../secrets/redis-acl-provisioner.js";
import type { SpawnPort, ProcManagePort, WorkerLifecyclePort, WorkerHandle, EnsuredWorker } from "./spawn-port.js";
import type { WorkerRegistry, WorkerRecord, UdsLivenessProbe } from "./worker-registry-redis.js";

/** The only source of `eagerPin` (AD-7, C3), never defaulted. */
export interface TenantSpawnConfig extends SpawnEnvSources {
  readonly secretsRef: SecretsRef;
  readonly eagerPin: boolean;
}

/** `undefined` for an unknown/deregistered tenant, which is then never spawned. */
export interface TenantSpawnConfigView {
  readonly spawnConfigFor: (tenant: TenantId) => TenantSpawnConfig | undefined;
  /** Every tenant `spawnConfigFor` answers for. */
  readonly activeTenantIds: () => readonly TenantId[];
}

export interface WorkerLifecycleConfig {
  /** `WORKER_UDS_DIR`. */
  readonly udsDir: string;
  readonly workerEntry: string;
  readonly idleEvictMs: number;
  /** AD-9. */
  readonly heapCapMb?: number;
  /** Cap on slotted workers (spawning/live/draining). Unset → no cap. */
  readonly maxLiveWorkers?: number;
  readonly spawnReadyTimeoutMs: number;
  readonly spawnReadyPollMs: number;
  /**
   * Max automatic respawns per tenant within `restartWindowMs`, so a
   * boots-then-crashes worker cannot pin a core. Window-based, not reset on
   * `live`. Spawns for a request or by `startNeededWorkers` are not budgeted.
   */
  readonly maxRestartsPerWindow: number;
  readonly restartWindowMs: number;
  /**
   * When the liveness sweep hard-stops a still-draining worker. Longer than
   * `DRAIN_TIMEOUT_MS` plus teardown, so a cooperating worker exits first.
   */
  readonly drainKillAfterMs: number;
}

interface WorkerLifecycleDeps {
  readonly spawn: SpawnPort;
  readonly proc: ProcManagePort;
  readonly registry: WorkerRegistry;
  readonly probe: UdsLivenessProbe;
  readonly tenants: TenantSpawnConfigView;
  /**
   * Whether the tenant has a run that is being worked on or could be (ADR-0135).
   * An Err is "unknown": no worker is stopped or started on it.
   */
  readonly hasRunWork: (tenant: TenantId) => Promise<Result<boolean, HostError>>;
  /**
   * Injectable so tests can force an ADT invariant violation without
   * `mock.module`, whose mocks leak across test files in bun 1.3.x.
   */
  readonly lifecycle?: WorkerLifecycleAdt;
  /**
   * Per-tenant Redis ACL (ADR-0067, AD-6; `SUPERVISOR_REDIS_ACL_ENABLED`): a fresh
   * scoped credential per spawn, passed only through spawn env. A provisioning
   * error refuses the spawn. Unset → the worker uses the shared `REDIS_URL`.
   */
  readonly provisionRedisAcl?: (tenant: TenantId) => Promise<Result<AppliedAclCredential, HostError>>;
  readonly clock: () => number;
  readonly config: WorkerLifecycleConfig;
  readonly logger: LogPort;
}

export type WorkerLifecycleAdt = typeof import("./worker-lifecycle.js");

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The injected deps plus per-instance state, passed explicitly to every step. */
type LifecycleCtx = Omit<WorkerLifecycleDeps, "lifecycle"> & LifecycleState;

interface LifecycleState {
  readonly lifecycle: WorkerLifecycleAdt;
  readonly workers: WorkerTable;
  /**
   * One spawn flight per tenant, joined by every spawn source (cold request,
   * crash restart); otherwise two would bind the same socket and orphan one.
   */
  readonly spawns: SingleFlight<TenantId, Result<EnsuredWorker, HostError>>;
  /**
   * Overlapping sweeps would drive `onCrash` twice and drop the respawning
   * entry; an overlapping tick is skipped, not joined.
   */
  readonly livenessSweeps: SkipIfRunning<readonly TenantId[]>;
  /** A boot can outlast the interval; an overlapping sweep would boot the next tenant at the same time. */
  readonly startSweeps: SkipIfRunning<readonly TenantId[]>;
  /** Until the surviving workers are in the table, a tenant without an entry may still have one. */
  readonly readoption: { done: boolean };
  /** See `WorkerLifecyclePort.stopSpawning`. */
  readonly podStop: { begun: boolean };
}

/**
 * ESRCH is already `ok`, so a `!ok` is a real failure. The kill never aborts
 * control flow but is logged at the plan's severity.
 */
const signalWorker = async (ctx: LifecycleCtx, tenant: TenantId, pid: number, step: SignalStep): Promise<void> => {
  const r = await ctx.proc.signal(pid, step.sig);
  if (r.ok) return;
  const logCtx = { tenant, pid, sig: step.sig, error: formatHostError(r.error) };
  match(step.onFailure)
    .with("orphan-risk", () =>
      ctx.logger.error(
        "[worker-lifecycle] kill failed AFTER slot reclaim — worker may be orphaned (still bound to its UDS); live-worker count may be inaccurate",
        logCtx,
      ))
    .with("best-effort", () => ctx.logger.warn("[worker-lifecycle] signal failed (best-effort)", logCtx))
    .exhaustive();
};

const stopWorker = async (ctx: LifecycleCtx, tenant: TenantId, pid: number, reason: StopReason): Promise<void> => {
  for (const step of stopPlan(reason)) await signalWorker(ctx, tenant, pid, step);
};

/**
 * The outcome is returned, not swallowed: the record is the only way a restarted
 * supervisor rediscovers a worker, and the two callers handle a failure
 * differently.
 */
const persistRecord = async (ctx: LifecycleCtx, state: WorkerState): Promise<Result<void, HostError>> => {
  const record = workerRecordOf(state);
  if (record === undefined) return ok(undefined);
  return ctx.registry.put(record);
};

const removeRecord = async (ctx: LifecycleCtx, tenant: TenantId): Promise<void> => {
  const r = await ctx.registry.remove(tenant);
  if (!r.ok) ctx.logger.warn("[worker-lifecycle] registry remove failed (continuing)", { tenant });
};

/** The slot is free before the record's I/O, so a refused write cannot hold it. */
const forgetWorker = async (ctx: LifecycleCtx, tenant: TenantId): Promise<void> => {
  ctx.workers.release(tenant);
  await removeRecord(ctx, tenant);
};

/** A draining worker exited: land `drainComplete`, then free the slot and the record. */
const completeDrain = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  draining: WorkerState,
  invariantMessage: string,
): Promise<void> => {
  const done = ctx.lifecycle.drainComplete(draining, ctx.clock());
  if (!done.ok) ctx.logger.error(invariantMessage, { tenant });
  await forgetWorker(ctx, tenant);
};

/**
 * The entry is released before signalling: the exit watcher keys on "is the
 * entry still this incarnation?", so a deliberate kill must not read as a crash.
 */
const abortSpawn = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  pid: number,
  reason: Extract<StopReason, "abort-unannounced-spawn" | "abort-announced-spawn">,
): Promise<Result<never, HostError>> => {
  ctx.workers.release(tenant);
  await stopWorker(ctx, tenant, pid, reason);
  return err(workerUnavailable(tenant));
};

/**
 * Immediate revoke for `evict` (multi-tenant spec FR-029 / NFR-012) and a drain
 * that never ends: forget entry and record first (as in `abortSpawn`), then
 * SIGTERM+SIGKILL with no wait, so the live-worker count (FR-033) cannot
 * under-count. Graceful stop is `drain`.
 */
const hardStopAndForget = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  pid: number | undefined,
): Promise<void> => {
  await forgetWorker(ctx, tenant);
  if (pid === undefined) return;
  await stopWorker(ctx, tenant, pid, "hard-stop");
};

type BootOutcome = "ready" | "timed-out" | "pod-stopping";

const waitForUds = async (ctx: LifecycleCtx, record: WorkerRecord): Promise<BootOutcome> => {
  const deadline = ctx.clock() + ctx.config.spawnReadyTimeoutMs;
  for (;;) {
    let alive = false;
    try {
      alive = await ctx.probe(record);
    } catch (e) {
      ctx.logger.warn("[worker-lifecycle] UDS probe threw during spawn-wait — treating as not-ready", {
        tenant: record.tenant,
        error: e instanceof Error ? e.message : String(e),
      });
      alive = false;
    }
    if (ctx.podStop.begun) return "pod-stopping";
    if (alive) return "ready";
    if (ctx.clock() >= deadline) return "timed-out";
    await sleep(ctx.config.spawnReadyPollMs);
  }
};

const refuseWhileStopping = (ctx: LifecycleCtx, tenant: TenantId): Result<never, HostError> => {
  ctx.logger.info("[worker-lifecycle] pod is shutting down — refusing new worker", { tenant });
  return err(workerUnavailable(tenant));
};

/** A tenant whose worker still holds its socket is refused later, by `WorkerTable.reserve`. */
const admitSpawn = (ctx: LifecycleCtx, tenant: TenantId): Result<TenantSpawnConfig, HostError> => {
  const { config, logger } = ctx;
  if (ctx.podStop.begun) return refuseWhileStopping(ctx, tenant);
  if (config.maxLiveWorkers !== undefined && ctx.workers.liveCount() >= config.maxLiveWorkers) {
    logger.warn("[worker-lifecycle] at SUPERVISOR_MAX_LIVE_WORKERS — refusing new worker", { tenant, cap: config.maxLiveWorkers });
    return err(workerUnavailable(tenant));
  }

  const spawnCfg = ctx.tenants.spawnConfigFor(tenant);
  if (spawnCfg === undefined) {
    logger.warn("[worker-lifecycle] no spawn config for tenant — refusing", { tenant });
    return err(workerUnavailable(tenant));
  }
  return ok(spawnCfg);
};

/** `undefined` when provisioning is not wired. A failure releases the reserved slot. */
const provisionAclCredential = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
): Promise<Result<AppliedAclCredential | undefined, HostError>> => {
  if (ctx.provisionRedisAcl === undefined) return ok(undefined);
  const cred = await ctx.provisionRedisAcl(tenant);
  if (cred.ok) return cred;
  ctx.logger.error("[worker-lifecycle] redis ACL provisioning failed — refusing spawn (fail-closed)", {
    tenant,
    error: formatHostError(cred.error),
  });
  ctx.workers.release(tenant);
  return err(workerUnavailable(tenant));
};

const buildSpawnEnv = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  spawnCfg: TenantSpawnConfig,
): Promise<Result<Readonly<Record<string, string>> | undefined, HostError>> => {
  const cred = await provisionAclCredential(ctx, tenant);
  return cred.ok ? ok(composeSpawnEnv(spawnCfg, cred.value)) : cred;
};

/** A failure releases the reserved slot. */
const spawnWorkerProcess = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  spawnCfg: TenantSpawnConfig,
  udsPath: string,
  extraEnv: Readonly<Record<string, string>> | undefined,
): Promise<Result<WorkerHandle, HostError>> => {
  const { config } = ctx;
  // Again after `admitSpawn`: the shutdown may have begun while the credential was provisioned.
  if (ctx.podStop.begun) {
    ctx.workers.release(tenant);
    return refuseWhileStopping(ctx, tenant);
  }
  const spawnResult = await ctx.spawn.spawn({
    tenant,
    secretsRef: spawnCfg.secretsRef, // reference only (multi-tenant spec FR-005)
    workerEntry: config.workerEntry,
    udsPath,
    ...(config.heapCapMb !== undefined ? { heapCapMb: config.heapCapMb } : {}),
    ...(extraEnv !== undefined ? { extraEnv } : {}),
  });
  if (!spawnResult.ok) {
    // Log the underlying cause (ENOMEM/ENOENT/fork limit); the caller sees 503.
    ctx.logger.error("[worker-lifecycle] spawn failed — worker-unavailable (contained)", {
      tenant,
      error: formatHostError(spawnResult.error),
    });
    ctx.workers.release(tenant);
    return err(workerUnavailable(tenant));
  }
  return spawnResult;
};

/** Any failure aborts the spawn and kills the process. */
const markWorkerLive = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  handle: WorkerHandle,
  udsPath: string,
): Promise<Result<WorkerState, HostError>> => {
  const { logger, clock } = ctx;
  const probeRecord: WorkerRecord = {
    tenant,
    pid: handle.pid,
    udsPath,
    startedAt: clock(),
    health: "live",
  };
  const boot = await waitForUds(ctx, probeRecord);
  if (boot !== "ready") {
    match(boot)
      .with("timed-out", () =>
        logger.warn("[worker-lifecycle] worker UDS did not become ready in time — killing + worker-unavailable", { tenant, pid: handle.pid }))
      .with("pod-stopping", () =>
        logger.info("[worker-lifecycle] pod is shutting down — killing a worker that is still booting and holds no work", { tenant, pid: handle.pid }))
      .exhaustive();
    return abortSpawn(ctx, tenant, handle.pid, "abort-unannounced-spawn");
  }

  const current = ctx.workers.get(tenant);
  if (current === undefined || current.phase !== "spawning") {
    // Replaced concurrently (e.g. an evict): never resurrect a stale spawn.
    logger.warn("[worker-lifecycle] spawning state vanished before workerLive — refusing", { tenant });
    return abortSpawn(ctx, tenant, handle.pid, "abort-unannounced-spawn");
  }
  const liveResult = ctx.lifecycle.workerLive(current, handle.pid, udsPath, clock());
  if (!liveResult.ok) {
    logger.error("[worker-lifecycle] workerLive transition rejected (invariant)", { tenant });
    return abortSpawn(ctx, tenant, handle.pid, "abort-unannounced-spawn");
  }
  ctx.workers.replace(liveResult.value);
  return ok(liveResult.value);
};

/**
 * A live worker without a record is a permanent split-brain: a restarted
 * supervisor could neither readopt nor evict it while it holds the tenant's
 * socket and credentials. So an unwritable record tears the worker down.
 */
const persistLiveOrAbort = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  pid: number,
  live: WorkerState,
): Promise<Result<void, HostError>> => {
  const persisted = await persistRecord(ctx, live);
  if (persisted.ok) return ok(undefined);
  ctx.logger.error(
    "[worker-lifecycle] registry put failed for a live worker — killing it rather than leaving an unreadoptable orphan",
    { tenant, pid, error: formatHostError(persisted.error) },
  );
  return abortSpawn(ctx, tenant, pid, "abort-announced-spawn");
};

/**
 * Only for the same incarnation (pid), so a deliberate evict, which releases the
 * entry first, triggers nothing. A `live` exit is a crash (AD-8); a `draining`
 * exit is the expected end of a drain (multi-tenant spec FR-017), never respawned.
 */
const handleSpawnedWorkerExit = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  pid: number,
  code: number | null,
): Promise<void> => {
  const cur = ctx.workers.get(tenant);
  if (cur === undefined) return;
  if (cur.phase === "draining" && cur.pid === pid) {
    await completeDrain(ctx, tenant, cur, "[worker-lifecycle] drainComplete rejected on draining exit (invariant)");
    return;
  }
  if (cur.phase === "live" && cur.pid === pid) {
    await onCrash(ctx, tenant, code);
  }
};

/** `handle.exited` is the only exit signal for a worker this process spawned (multi-tenant spec FR-014/FR-015). */
const watchWorkerExit = (ctx: LifecycleCtx, tenant: TenantId, handle: WorkerHandle): void => {
  ctx.workers.markWatched(tenant);
  void handle.exited.then((code) => handleSpawnedWorkerExit(ctx, tenant, handle.pid, code)).catch((error) => {
    // The terminal promise boundary: must not throw even with a broken logger.
    try {
      ctx.logger.error("[worker-lifecycle] exit watcher threw", {
        tenant,
        error: safeErrorMessage(error),
      });
    } catch {
      // No further diagnostic seam is available here.
    }
  });
};

/** Lazy spawn (AD-7). Any failure is this tenant's `worker-unavailable` and touches no other entry. */
const lazySpawn = async (ctx: LifecycleCtx, tenant: TenantId): Promise<Result<EnsuredWorker, HostError>> => {
  const admitted = admitSpawn(ctx, tenant);
  if (!admitted.ok) return admitted;
  const spawnCfg = admitted.value;

  // The socket derives from the TenantId alone (multi-tenant spec FR-004).
  const udsPath = workerSocketPath(ctx.config.udsDir, tenant);

  // Reserve synchronously, before any await, so check-then-reserve is atomic on
  // Bun's single thread (multi-tenant spec FR-033): distinct cold tenants would
  // otherwise all read the same `liveCount()` across the ACL await and overshoot
  // the cap. Every later failure releases the slot.
  const claim = ctx.workers.reserve(ctx.lifecycle.requestWorker(tenant, ctx.clock()));
  if (claim.kind === "blocked") {
    ctx.logger.warn("[worker-lifecycle] tenant's worker still holds its socket — refusing a replacement until it exits", {
      tenant,
      phase: claim.by,
    });
    return err(workerUnavailable(tenant));
  }

  const extraEnv = await buildSpawnEnv(ctx, tenant, spawnCfg);
  if (!extraEnv.ok) return extraEnv;

  const spawned = await spawnWorkerProcess(ctx, tenant, spawnCfg, udsPath, extraEnv.value);
  if (!spawned.ok) return spawned;
  const handle = spawned.value;

  const live = await markWorkerLive(ctx, tenant, handle, udsPath);
  if (!live.ok) return live;
  const persisted = await persistLiveOrAbort(ctx, tenant, handle.pid, live.value);
  if (!persisted.ok) return persisted;

  watchWorkerExit(ctx, tenant, handle);
  return ok({ udsPath });
};

const spawnSingleFlight = (ctx: LifecycleCtx, tenant: TenantId): Promise<Result<EnsuredWorker, HostError>> =>
  ctx.spawns.run(tenant, () => lazySpawn(ctx, tenant));

const ensureWorker = async (ctx: LifecycleCtx, tenant: TenantId): Promise<Result<EnsuredWorker, HostError>> => {
  const existing = ctx.workers.get(tenant);
  if (existing !== undefined && existing.phase === "live") {
    const touched = ctx.lifecycle.touch(existing, ctx.clock());
    if (touched.ok) ctx.workers.replace(touched.value);
    return ok({ udsPath: existing.udsPath });
  }
  return spawnSingleFlight(ctx, tenant);
};

/** On give-up the tenant stays unavailable until a request or `startNeededWorkers` spawns it. */
const chargeRestartBudget = (ctx: LifecycleCtx, tenant: TenantId): "restart" | "give-up" => {
  const { config } = ctx;
  const now = ctx.clock();
  const decision = ctx.workers.chargeRestart(tenant, (prior) => decideCrashRestart(prior, config, now));
  if (decision.action === "give-up") {
    ctx.logger.error("[worker-lifecycle] worker crash-loop budget exhausted — NOT restarting it at once (a request, or a sweep that finds the tenant needs a worker, starts it again)", {
      tenant,
      restartsInWindow: decision.budget.restartsInWindow,
      windowMs: config.restartWindowMs,
    });
    return "give-up";
  }
  return "restart";
};

const onCrash = async (
  ctx: LifecycleCtx,
  tenant: TenantId,
  exitCode: number | null,
): Promise<Result<void, HostError>> => {
  const { logger } = ctx;
  const current = ctx.workers.get(tenant);
  if (current === undefined) return ok(undefined);
  if (ctx.podStop.begun) {
    // An adopted worker has no observable exit code, so null is not proof of a crash.
    if (exitCode === 0) logger.info("[worker-lifecycle] worker drained and exited during pod shutdown", { tenant });
    else logger.warn("[worker-lifecycle] worker exited without a clean exit code during pod shutdown — its runs may be cut off", { tenant, exitCode });
    await forgetWorker(ctx, tenant);
    return ok(undefined);
  }
  const crashed = ctx.lifecycle.crash(current, exitCode, ctx.clock());
  if (!crashed.ok) {
    logger.warn("[worker-lifecycle] crash from non-crashable phase — dropping entry", { tenant, phase: current.phase });
    await forgetWorker(ctx, tenant);
    return ok(undefined);
  }
  ctx.workers.replace(crashed.value);
  await removeRecord(ctx, tenant);

  // Restart only this tenant's worker (AD-8, multi-tenant spec FR-015).
  if (chargeRestartBudget(ctx, tenant) === "give-up") {
    ctx.workers.release(tenant);
    return ok(undefined);
  }

  // Restart at the cap: release the entry first so the admission check does not
  // count the tenant's own restarting slot against SUPERVISOR_MAX_LIVE_WORKERS.
  ctx.workers.release(tenant);
  const respawn = await spawnSingleFlight(ctx, tenant);
  if (!respawn.ok) {
    logger.warn("[worker-lifecycle] restart respawn failed — tenant remains unavailable until a request or a sweep starts it", { tenant });
  }
  return ok(undefined);
};

const drain = async (ctx: LifecycleCtx, tenant: TenantId): Promise<Result<void, HostError>> => {
  const { logger } = ctx;
  const current = ctx.workers.get(tenant);
  if (current === undefined || current.phase !== "live") return ok(undefined);
  // A rejection for a confirmed-live worker is an ADT invariant violation, not
  // the no-op above, so it surfaces as worker-unavailable.
  const draining = ctx.lifecycle.beginDrain(current, ctx.clock());
  if (!draining.ok) {
    logger.error("[worker-lifecycle] beginDrain rejected for a confirmed-live worker (invariant)", {
      tenant,
      error: draining.error.message,
    });
    return err(workerUnavailable(tenant));
  }
  const next = draining.value;
  ctx.workers.replace(next);
  // Best-effort, unlike the spawn path: the draining record is transitional, and
  // killing the worker to force consistency would discard the in-flight work the
  // drain exists to preserve. A stale `live` record is pruned after exit.
  const persistedDrain = await persistRecord(ctx, next);
  if (!persistedDrain.ok) {
    logger.warn(
      "[worker-lifecycle] registry put failed for a draining worker (continuing — the drain exit path removes the record)",
      { tenant, error: formatHostError(persistedDrain.error) },
    );
  }
  await stopWorker(ctx, tenant, next.pid, "drain");
  return ok(undefined);
};

const evict = async (ctx: LifecycleCtx, tenant: TenantId): Promise<Result<void, HostError>> => {
  const current = ctx.workers.get(tenant);
  if (current === undefined) return ok(undefined);
  await hardStopAndForget(ctx, tenant, lifecycleAdt.holdsProcess(current) ? current.pid : undefined);
  return ok(undefined);
};

const reconcileReadopt = async (
  ctx: LifecycleCtx,
): Promise<Result<{ readonly adopted: readonly TenantId[]; readonly pruned: readonly TenantId[] }, HostError>> => {
  const result = await ctx.registry.reconcileReadopt();
  if (!result.ok) return err(result.error);
  const adoptedTenants: TenantId[] = [];
  for (const { record } of result.value.adopted) {
    ctx.workers.replace(adoptedState(record, ctx.clock()));
    adoptedTenants.push(record.tenant);
  }
  // The table is empty after a restart, but a re-run must drop stale entries.
  for (const tenant of result.value.pruned) {
    const cur = ctx.workers.get(tenant);
    if (cur !== undefined && !lifecycleAdt.holdsProcess(cur)) ctx.workers.release(tenant);
  }
  ctx.readoption.done = true;
  return ok({ adopted: adoptedTenants, pruned: result.value.pruned });
};

/**
 * Why a tenant needs a worker without a request: the one question both sweeps ask,
 * so neither stops what the other would start. `unknown` stops and starts nothing.
 */
type WorkerNeed = "eager-pin" | "unfinished-runs" | "none" | "unknown";

const workerNeedOf = async (ctx: LifecycleCtx, tenant: TenantId): Promise<WorkerNeed> => {
  if (ctx.tenants.spawnConfigFor(tenant)?.eagerPin === true) return "eager-pin";
  const work = await ctx.hasRunWork(tenant);
  if (work.ok) return work.value ? "unfinished-runs" : "none";
  ctx.logger.warn("[worker-lifecycle] could not read the tenant's runs — leaving its worker as it is until the next sweep", {
    tenant,
    error: formatHostError(work.error),
  });
  return "unknown";
};

/**
 * No request for `idleEvictMs` does not mean no work: a run goes on without one.
 * The stop is a drain, for whatever arrived after the check (ADR-0135).
 */
const idleEvictSweep = async (ctx: LifecycleCtx): Promise<readonly TenantId[]> => {
  const { lifecycle, config } = ctx;
  const isIdle = (state: WorkerState | undefined): boolean =>
    state !== undefined && lifecycle.isIdle(state, config.idleEvictMs, ctx.clock());
  const evicted: TenantId[] = [];
  for (const [tenant] of ctx.workers.snapshot()) {
    if (!isIdle(ctx.workers.get(tenant))) continue;
    if ((await workerNeedOf(ctx, tenant)) !== "none") continue;
    // Again after the await: a request may have arrived.
    if (!isIdle(ctx.workers.get(tenant))) continue;
    ctx.logger.info("[worker-lifecycle] worker is idle — stopping it", { tenant, idleEvictMs: config.idleEvictMs });
    const drained = await drain(ctx, tenant);
    if (drained.ok) evicted.push(tenant);
  }
  return evicted;
};

/** One at a time, so a pod with many tenants does not boot them all at once. See `WorkerLifecyclePort.startNeededWorkers`. */
const startNeededWorkers = async (ctx: LifecycleCtx): Promise<readonly TenantId[]> => {
  if (!ctx.readoption.done) {
    ctx.logger.warn("[worker-lifecycle] surviving workers are not re-adopted yet — starting none without a request");
    return [];
  }
  const started: TenantId[] = [];
  for (const tenant of ctx.tenants.activeTenantIds()) {
    if (ctx.podStop.begun) break;
    if (ctx.workers.get(tenant) !== undefined) continue;
    const need = await workerNeedOf(ctx, tenant);
    // Again after the await: a request may have started one.
    if (need === "none" || need === "unknown" || ctx.workers.get(tenant) !== undefined) continue;
    ctx.logger.info("[worker-lifecycle] starting a worker without a request", { tenant, need });
    // A refusal is logged where it is decided; the next sweep tries again.
    if ((await spawnSingleFlight(ctx, tenant)).ok) started.push(tenant);
  }
  return started;
};

/** `undefined` is inconclusive: a throwing probe must not synthesize a crash for a healthy worker. */
const probeAlive = async (ctx: LifecycleCtx, tenant: TenantId, pid: number): Promise<boolean | undefined> => {
  try {
    return await ctx.proc.isAlive(pid);
  } catch (e) {
    ctx.logger.warn("[worker-lifecycle] liveness probe threw — skipping this tick", {
      tenant,
      pid,
      error: e instanceof Error ? e.message : String(e),
    });
    return undefined;
  }
};

/** Only this dead incarnation is finalised; a concurrent replacement is left alone. */
const finalizeDeadAdoptedWorker = async (ctx: LifecycleCtx, tenant: TenantId, pid: number): Promise<boolean> => {
  const { logger } = ctx;
  const cur = ctx.workers.get(tenant);
  if (cur === undefined || !lifecycleAdt.holdsProcess(cur) || cur.pid !== pid) return false;
  if (cur.phase === "draining") {
    // The expected end of a drain (multi-tenant spec FR-017), never restarted.
    logger.info("[worker-lifecycle] re-adopted draining worker has exited — drain complete (no restart)", { tenant, pid });
    await completeDrain(ctx, tenant, cur, "[worker-lifecycle] drainComplete rejected on draining liveness-death (invariant)");
    return true;
  }
  logger.warn("[worker-lifecycle] re-adopted worker is dead (no exited watcher) — driving crash/restart", { tenant, pid });
  // A re-parented worker has no observable exit code.
  const r = await onCrash(ctx, tenant, null);
  if (!r.ok) {
    logger.error("[worker-lifecycle] onCrash for dead re-adopted worker failed", { tenant, error: formatHostError(r.error) });
  }
  return true;
};

const sweepAdoptedWorkers = async (ctx: LifecycleCtx): Promise<readonly TenantId[]> => {
  // Only re-adopted (unwatched) workers; watched ones have an exit watcher.
  const candidates: Array<{ tenant: TenantId; pid: number }> = [];
  for (const [tenant, state] of ctx.workers.snapshot()) {
    if (ctx.workers.isWatched(tenant)) continue;
    if (lifecycleAdt.holdsProcess(state)) candidates.push({ tenant, pid: state.pid });
  }
  const dead: TenantId[] = [];
  for (const { tenant, pid } of candidates) {
    const alive = await probeAlive(ctx, tenant, pid);
    if (alive === undefined || alive) continue;
    if (await finalizeDeadAdoptedWorker(ctx, tenant, pid)) dead.push(tenant);
  }
  return dead;
};

/**
 * Watched or re-adopted alike: a draining worker holds the tenant's one socket,
 * so a drain that never ends would block its replacement forever.
 */
const stopOverdueDrains = async (ctx: LifecycleCtx): Promise<readonly TenantId[]> => {
  const now = ctx.clock();
  const stopped: TenantId[] = [];
  for (const [tenant, state] of ctx.workers.snapshot()) {
    if (state.phase !== "draining" || !drainOverdue(state, ctx.config.drainKillAfterMs, now)) continue;
    // Re-read: an earlier stop in this loop awaited, and the entry may have moved on.
    if (ctx.workers.get(tenant) !== state) continue;
    ctx.logger.error("[worker-lifecycle] draining worker outlived its drain — hard-stopping it", {
      tenant,
      pid: state.pid,
      drainAgeMs: now - state.drainStartedAt,
    });
    await hardStopAndForget(ctx, tenant, state.pid);
    stopped.push(tenant);
  }
  return stopped;
};

/**
 * Without this, a re-adopted worker that later crashes would stay `live` and its
 * tenant would be wedged at 503 forever (an eager-pinned one is never
 * idle-evicted either). See `WorkerLifecyclePort.livenessSweep`.
 */
const livenessSweep = (ctx: LifecycleCtx): Promise<readonly TenantId[]> =>
  ctx.livenessSweeps.run(async () => [...(await stopOverdueDrains(ctx)), ...(await sweepAdoptedWorkers(ctx))], []);

export const createWorkerLifecycle = (deps: WorkerLifecycleDeps): WorkerLifecyclePort => {
  const lifecycle = deps.lifecycle ?? lifecycleAdt;
  const ctx: LifecycleCtx = {
    ...deps,
    lifecycle,
    workers: createWorkerTable((state) => lifecycle.occupiesSlot(state)),
    spawns: singleFlight(),
    livenessSweeps: skipIfRunning(),
    startSweeps: skipIfRunning(),
    readoption: { done: false },
    podStop: { begun: false },
  };

  return {
    ensureWorker: (tenant) => ensureWorker(ctx, tenant),
    drain: (tenant) => drain(ctx, tenant),
    evict: (tenant) => evict(ctx, tenant),
    onCrash: (tenant, exitCode) => onCrash(ctx, tenant, exitCode),
    reconcileReadopt: () => reconcileReadopt(ctx),
    liveWorkerCount: () => ctx.workers.liveCount(),
    idleEvictSweep: () => idleEvictSweep(ctx),
    livenessSweep: () => livenessSweep(ctx),
    startNeededWorkers: () => ctx.startSweeps.run(() => startNeededWorkers(ctx), []),
    stopSpawning: () => { ctx.podStop.begun = true; },
  };
};
