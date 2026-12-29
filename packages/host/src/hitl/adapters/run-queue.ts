/**
 * RunQueue adapter (ADR-0060): the wake-up trigger over the framework's
 * `QueueBackend`. The queue carries only the run id and tenant, never run
 * state. Each enqueue is a fresh job (no `jobId` dedup), so a resume
 * re-enqueue always works; a single-flight Redis lease around `processRun`
 * keeps a double-approval from running side-effecting nodes twice.
 */

import { match } from "ts-pattern";
import { ok, err, safeErrorMessage, tryRunId } from "@fuguejs/framework";
import type { Result, RunId, QueueBackend, QueueHandle } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import { formatHostError, internalInvariantViolated } from "../../domain/host-error.js";
import { tenantId } from "../../domain/tenant.js";
import type { TenantId } from "../../domain/tenant.js";
import type { HitlRedisPort, LogPort } from "../../ports.js";
import type { RunLease, RunLeaseIssuer, RunQueuePort } from "../ports.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import { isJsonObject } from "../json-object.js";
import { runLeaseKey } from "./run-lease-key.js";

type RunTrigger = { readonly state: RunId; readonly context: { readonly tenant: TenantId } };

/** Parse durable queue data before it can name a lock key or issue a lease. */
export const parseRunTrigger = (
  value: unknown,
  expectedTenant: TenantId,
): Result<RunTrigger, HostError> => {
  if (!isJsonObject(value) || !isJsonObject(value.context)) {
    return err(internalInvariantViolated("invalid HITL queue trigger envelope", {}));
  }
  if (typeof value.state !== "string") {
    return err(internalInvariantViolated("invalid HITL queue trigger run id", {}));
  }
  const runId = tryRunId(value.state);
  if (!runId.ok) {
    return err(internalInvariantViolated("invalid HITL queue trigger run id", {
      reason: runId.error,
    }));
  }
  if (typeof value.context.tenant !== "string") {
    return err(internalInvariantViolated("invalid HITL queue trigger tenant", {
      runId: runId.value,
    }));
  }
  const parsedTenant = tenantId(value.context.tenant);
  if (!parsedTenant.ok) {
    return err(internalInvariantViolated("invalid HITL queue trigger tenant", {
      runId: runId.value,
      reason: parsedTenant.error.kind,
    }));
  }
  if (parsedTenant.value !== expectedTenant) {
    return err(internalInvariantViolated(`cross-tenant wakeup for '${runId.value}'`, {
      runId: runId.value,
      expectedTenant,
      actualTenant: parsedTenant.value,
    }));
  }
  return ok({ state: runId.value, context: { tenant: parsedTenant.value } });
};

interface RunQueueDeps {
  readonly backend: QueueBackend;
  readonly redis: HitlRedisPort;
  readonly leaseIssuer: RunLeaseIssuer;
  /**
   * Lock keys are forced under `fugue:<tenant>:hitl:lock:`, so under the
   * per-tenant Redis ACL a queue cannot name another tenant's run locks
   * (AD-4 / FR-013 / SC-001).
   */
  readonly tenant: TenantId;
  readonly queueName?: string;
  /**
   * Bounds how long a crashed worker's lock blocks a run. Should exceed the
   * longest execution slice (resume to next gate), not the human wait.
   */
  readonly lockTtlSec: number;
  /** Delay before a wakeup that lost the lock is re-enqueued (avoids a hot loop). Default 1000ms. */
  readonly lockContentionDelayMs?: number;
  /** Queue attempts per wakeup job before it is dead-lettered. Default 5. */
  readonly maxAttempts?: number;
  readonly newLockToken?: () => string;
  readonly logger?: LogPort;
}

export interface RunWorker {
  /**
   * Take no more wakeups and let the running slices finish. One still running
   * after `drainMs` is handed over: aborted, its lease released and its wakeup
   * put back, so another worker resumes it from its last checkpoint (ADR-0134).
   */
  close(drainMs: number): Promise<void>;
}

interface RunQueueHandle {
  readonly queue: RunQueuePort;
  /** Start the worker; the processor is `HitlRunService.processRun`. */
  startWorker(processRun: ProcessRunFn, opts?: { concurrency?: number }): RunWorker;
}

export const hitlQueueName = (tenant: TenantId, configured?: string): string => {
  const name = configured ?? `fugue-${tenant}-hitl-runs`;
  if (name.length === 0 || name.includes(":")) {
    throw new RangeError("HITL queue name must be non-empty and must not contain ':' (BullMQ restriction)");
  }
  return name;
};

type ProcessRunFn = (lease: RunLease) => Promise<Result<void, HostError>>;
/** Why a slice lost its lease before it settled. */
type LeaseLoss = HostError | "ownership-lost" | "handed-over";
type Enqueue = (runId: RunId, opts?: { delayMs?: number }) => Promise<Result<void, HostError>>;

interface WakeupContext {
  readonly redis: HitlRedisPort;
  readonly leaseIssuer: RunLeaseIssuer;
  readonly tenant: TenantId;
  readonly lockTtlSec: number;
  readonly contentionDelayMs: number;
  readonly newLockToken: () => string;
  readonly enqueue: Enqueue;
  readonly logger: LogPort | undefined;
}

const describeLeaseLoss = (loss: LeaseLoss): string =>
  match(loss)
    .with("handed-over", () => "slice handed over because the host is stopping")
    .with("ownership-lost", (lost) => `lock renewal failed: ${lost}`)
    .otherwise((failure) => `lock renewal failed: ${failure.kind}`);

const logLeaseLoss = (logger: LogPort | undefined, runId: RunId, loss: LeaseLoss): void => {
  if (loss === "handed-over") {
    logWithoutThrowing(logger, "info", "hitl: host stopping — handing the running slice over to another worker", { runId });
    return;
  }
  logWithoutThrowing(logger, "error", "hitl: lock renewal failed — aborting run slice for retry", {
    runId,
    error: loss === "ownership-lost" ? loss : loss.kind,
  });
};

const createEnqueue = (
  handle: QueueHandle<RunId, { readonly tenant: TenantId }>,
  tenant: TenantId,
): Enqueue =>
  async (runId, opts) => {
    try {
      // No `jobId`: a resume re-enqueue is never rejected as a duplicate.
      await handle.enqueue(
        runId,
        { state: runId, context: { tenant } } satisfies RunTrigger,
        opts?.delayMs !== undefined ? { delayMs: opts.delayMs } : undefined,
      );
      return ok(undefined);
    } catch (e) {
      return err({ kind: "redis-unavailable", operation: `HITL enqueue: ${safeErrorMessage(e)}` });
    }
  };

type RunLockClaim =
  | { readonly kind: "acquired"; readonly lockToken: string }
  | { readonly kind: "deferred" };

const DEFERRED: RunLockClaim = { kind: "deferred" };

/**
 * Single-flight: only one worker processes a given run at a time. Every lease
 * carries a fresh owner token; release compares that token atomically so an
 * expired holder cannot delete a successor's lease.
 */
const acquireRunLockOrDefer = async (ctx: WakeupContext, runId: RunId): Promise<RunLockClaim> => {
  const lockToken = ctx.newLockToken();
  const acquired = await ctx.redis.setNx(runLeaseKey(ctx.tenant, runId), lockToken, { expiresInSec: ctx.lockTtlSec });
  if (!acquired.ok) {
    // Throw so the queue retries this wakeup rather than acking and dropping it.
    throw new Error(`hitl: lock acquire failed for ${runId}: ${acquired.error.kind}`, { cause: acquired.error });
  }
  if (acquired.value) return { kind: "acquired", lockToken };

  // Another worker holds the lock and may already have read "no decision"
  // and parked: dropping this wakeup would strand a decided run, so defer it.
  logWithoutThrowing(ctx.logger, "warn", "hitl: run already in flight — deferring wakeup", { runId });
  const requeued = await ctx.enqueue(runId, { delayMs: ctx.contentionDelayMs });
  if (!requeued.ok) {
    throw new Error(`hitl: failed to defer wakeup for ${runId}: ${requeued.error.kind}`, { cause: requeued.error });
  }
  return DEFERRED;
};

interface LeaseRenewal {
  readonly lease: RunLease;
  readonly drain: () => Promise<void>;
  readonly loss: () => LeaseLoss | undefined;
  readonly stop: () => void;
}

/**
 * A lock is a lease, not a permanent mutex. Renew before half its TTL
 * elapses, always with the owner token, and fail closed if ownership
 * cannot be verified by the construction-validated lease port. `handover` gives
 * the lease up while it is still owned.
 */
const startLeaseRenewal = (ctx: WakeupContext, runId: RunId, lockToken: string, handover: AbortSignal): LeaseRenewal => {
  const renewEveryMs = Math.max(1, Math.floor(ctx.lockTtlSec * 500));
  const leaseController = new AbortController();
  const lease = ctx.leaseIssuer.issue(runId, lockToken, leaseController.signal);
  let loss: LeaseLoss | undefined;
  let renewalTail: Promise<void> = Promise.resolve();
  const loseLease = (cause: LeaseLoss): void => {
    if (loss !== undefined) return;
    loss = cause;
    logLeaseLoss(ctx.logger, runId, cause);
    leaseController.abort(cause);
  };
  const handOver = (): void => loseLease("handed-over");
  if (handover.aborted) handOver();
  else handover.addEventListener("abort", handOver, { once: true });
  const renewLease = (): void => {
    renewalTail = renewalTail.then(async () => {
      if (loss !== undefined) return;
      try {
        const renewed = await ctx.redis.compareAndExpire(runLeaseKey(ctx.tenant, runId), lockToken, ctx.lockTtlSec);
        if (!renewed.ok) loseLease(renewed.error);
        else if (!renewed.value) loseLease("ownership-lost");
      } catch (error) {
        loseLease({ kind: "redis-unavailable", operation: `HITL lease renewal: ${safeErrorMessage(error)}` });
      }
    });
  };
  const renewalTimer = setInterval(renewLease, renewEveryMs);
  return {
    lease,
    drain: () => renewalTail,
    loss: () => loss,
    stop: () => {
      clearInterval(renewalTimer);
      handover.removeEventListener("abort", handOver);
    },
  };
};

const releaseRunLock = async (ctx: WakeupContext, runId: RunId, lockToken: string): Promise<void> => {
  const released = await ctx.redis.compareAndDelete(runLeaseKey(ctx.tenant, runId), lockToken);
  if (!released.ok) {
    logWithoutThrowing(ctx.logger, "warn", "hitl: failed to release owned lock", {
      runId,
      error: released.error.kind,
    });
  } else if (!released.value) {
    // The TTL elapsed and a successor claimed the run. Lease-fenced writes in
    // run-store.ts keep this correct; the log line is the operator's trail
    // when investigating duplicated node side effects.
    logWithoutThrowing(ctx.logger, "warn", "hitl: lock lease was lost to a successor before release", {
      runId,
    });
  }
};

/** Run one slice under the held lock; always stop renewing and release the lock. */
const processRunUnderLock = async (
  ctx: WakeupContext,
  runId: RunId,
  lockToken: string,
  processRun: ProcessRunFn,
  handover: AbortSignal,
): Promise<void> => {
  const renewal = startLeaseRenewal(ctx, runId, lockToken, handover);
  try {
    const result = await processRun(renewal.lease);
    await renewal.drain();
    const loss = renewal.loss();
    // Thrown, so the queue delivers the wakeup again.
    if (loss !== undefined) throw new Error(`hitl: run ${runId}: ${describeLeaseLoss(loss)}`);
    if (!result.ok) {
      // A host-infra failure before the run settled: throw so the queue
      // retries. (A run that settled `failed` returns `ok`.)
      logWithoutThrowing(ctx.logger, "error", "hitl: processRun returned error — retrying", {
        runId,
        error: result.error.kind,
      });
      throw new Error(`hitl: processRun failed for ${runId}: ${result.error.kind}`, { cause: result.error });
    }
  } finally {
    renewal.stop();
    await renewal.drain();
    await releaseRunLock(ctx, runId, lockToken);
  }
};

const processWakeup = async (
  ctx: WakeupContext,
  data: unknown,
  processRun: ProcessRunFn,
  handover: AbortSignal,
): Promise<void> => {
  const trigger = parseRunTrigger(data, ctx.tenant);
  if (!trigger.ok) {
    throw new Error(`hitl: rejected durable wakeup: ${formatHostError(trigger.error)}`, {
      cause: trigger.error,
    });
  }
  const runId = trigger.value.state;
  const claim = await acquireRunLockOrDefer(ctx, runId);
  await match(claim)
    .with({ kind: "acquired" }, ({ lockToken }) => processRunUnderLock(ctx, runId, lockToken, processRun, handover))
    .with({ kind: "deferred" }, () => undefined)
    .exhaustive();
};

const startRunWorker = (
  ctx: WakeupContext,
  backend: QueueBackend,
  queueName: string,
  processRun: ProcessRunFn,
  concurrency: number,
): RunWorker => {
  const handover = new AbortController();
  const worker = backend.createWorker<RunId, { readonly tenant: TenantId }>(
    queueName,
    (job) => processWakeup(ctx, job.data, processRun, handover.signal),
    { concurrency },
  );
  // Reconciliation wakes an unfinished run again, so this is a trail for the operator.
  worker.onExhausted((jobId, error, attempts) => {
    logWithoutThrowing(ctx.logger, "error", "hitl: wakeup gave up after its last attempt", {
      jobId,
      attempts,
      error: safeErrorMessage(error),
    });
  });
  return {
    close: async (drainMs) => {
      const drained = setTimeout(() => handover.abort(), drainMs);
      try {
        await worker.close();
      } finally {
        clearTimeout(drained);
      }
    },
  };
};

export const createRunQueue = (deps: RunQueueDeps): RunQueueHandle => {
  const { backend, tenant, lockTtlSec, logger } = deps;
  const name = hitlQueueName(tenant, deps.queueName);
  const handle = backend.createQueue<RunId, { readonly tenant: TenantId }>(name, {
    defaultAttempts: deps.maxAttempts ?? 5,
  });
  const enqueue = createEnqueue(handle, tenant);
  const ctx: WakeupContext = {
    redis: deps.redis,
    leaseIssuer: deps.leaseIssuer,
    tenant,
    lockTtlSec,
    contentionDelayMs: deps.lockContentionDelayMs ?? 1000,
    newLockToken: deps.newLockToken ?? (() => crypto.randomUUID()),
    enqueue,
    logger,
  };

  const queue: RunQueuePort = {
    enqueue: (runId) => enqueue(runId),
    isHeld: async (runId) => {
      const owner = await deps.redis.get(runLeaseKey(tenant, runId));
      return owner.ok ? ok(owner.value !== null) : owner;
    },
  };

  return {
    queue,
    startWorker: (processRun, opts) => startRunWorker(ctx, backend, name, processRun, opts?.concurrency ?? 4),
  };
};
