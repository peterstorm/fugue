/**
 * The worker handler: execute or resume one leased run and settle what it came to.
 *
 * A park (AD-13): a slice parked for its delegated credential settles
 * `awaiting-reauthorization`, keeping a refusal's claims challenge for the
 * run's view only (ADR-0111), and notifies its owner team once while the window
 * (until the run deadline) is open; a park or wake past the window settles the
 * run failed{authority-unavailable{reauthorization-required}}, audited `expired`
 * once, and ends it.
 *
 * A review nobody decided while it was open (ADR-0137) settles its run failed
 * `review-expired`; a decision recorded before the gate was closed still counts.
 * Until then a wake with no decision to act on leaves the run as it is.
 *
 * A run handed over by a stopping host (ADR-0134) is not settled: it stays
 * `running`, and its wakeup is put back for the next host.
 *
 * A run that failed once it had reached a review, other than by a reviewer's
 * rejection, tells its owner team so, last (ADR-0131).
 *
 * A record parked awaiting re-authorization while holding no delegated
 * authority is an internal invariant breach wherever it is reached: refused on
 * poll, approval and presentation, and settled failed as that breach when
 * woken, never audited as an expired window.
 */

import { match } from "ts-pattern";
import { asReviewWindowMs, err, EXECUTOR_NODE_ID, frameworkError, ok, safeErrorMessage } from "@fuguejs/framework";
import type { DagId, FrameworkError, NodeId, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type {
  AwaitingReauthorizationStatus,
  HitlRunEnding,
} from "../domain/delegated-custody-contract.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import type { UserDelegatedAuthority } from "../domain/run-authority-contract.js";
import { acquire, release } from "../domain/concurrency.js";
import type { AcquireToken } from "../domain/concurrency.js";
import { checkCircuit, DEFAULT_CIRCUIT_CONFIG, markFailure, markSuccess } from "../domain/circuit-guard.js";
import type { CircuitConfig, CircuitPermit } from "../domain/circuit-guard.js";
import { classifyFrameworkError } from "../domain/framework-error-http.js";
import { boundFromRecord } from "../domain/bound-authority.js";
import type { RunExecOutcome, RunLease, RunStorePort, SettledRunOutcome } from "./ports.js";
import type { RunMetadata, RunRecord } from "./types.js";
import type { SuspendedStatus } from "./run-status.js";
import { actingPrincipalOf, delegatedRunOf, reauthorizationViewOf, reauthorizationWindowOpen } from "./run-view.js";
import { reviewWindowClosed, reviewWindowOf } from "./review-window.js";
import { notifyFailedRun, notifyReauthorization } from "./run-notices.js";
import { runHasWork } from "./run-work.js";
import { makeRunStoreJobLike } from "./run-store-job.js";
import type { RunStoreJob } from "./run-store-job.js";
import { makeOnDecisionConsumed, makeOnHumanReview } from "./human-review-hook.js";
import { discloseAndLogFrameworkError, logWithoutThrowing } from "../diagnostic-logging.js";
import { auditReauthorization, AWAITING_WITHOUT_DELEGATION, failureOfCall, presenterAt, readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";

type ExecuteCtx = Pick<HitlRunContext, "runStore" | "decisions" | "notifier" | "executor" | "clock" | "runTtl" | "delegatedAudience" | "audit" | "logger" | "concurrency" | "circuit" | "circuitConfigOf" | "deferDelayMs">;
type ProcessCtx = ExecuteCtx & Pick<HitlRunContext, "runAuthority" | "runQueue">;

/**
 * The failure a parked delegated run settles with once its window has closed.
 * The claims challenge is not carried onto it (ADR-0111): no client can answer
 * a closed window.
 */
const reauthorizationExpiredFailure = (authority: UserDelegatedAuthority, status: AwaitingReauthorizationStatus): FrameworkError => ({
  kind: "authority-unavailable",
  agentClientId: authority.agentClientId,
  scope: status.capability,
  cause: { kind: "reauthorization-required", reason: status.reason },
});

/**
 * What a run holding no delegated authority settles with if found parked: the
 * record is corrupt or hand-edited, so it settles as that broken invariant,
 * never as an authority failure no initiator could renew.
 */
const PARKED_WITHOUT_DELEGATION_FAILURE: FrameworkError = {
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `host invariant violated: ${AWAITING_WITHOUT_DELEGATION}`,
};

/** Map a host infra failure to a `FrameworkError` so it can settle a run's `failed` status. */
const asRunFailure = (hostError: HostError): FrameworkError => ({
  kind: "node-crash",
  retriability: "retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `host run execution failed: ${hostError.kind}`,
});

const settleRunOutcome = (
  runStore: RunStorePort,
  lease: RunLease,
  outcome: SettledRunOutcome,
): Promise<Result<void, HostError>> =>
  match(outcome)
    .with({ kind: "completed" }, (o) =>
      runStore.setStatus(lease, { kind: "completed", output: o.output }))
    // The job handle already persisted the checkpoint on suspend.
    .with({ kind: "suspended" }, (o) => runStore.setStatus(lease, o))
    // Parked for its initiator's re-authorization (AD-13): the custody stays.
    .with({ kind: "awaiting-reauthorization" }, (o) => runStore.setStatus(lease, o))
    .with({ kind: "failed" }, (o) =>
      runStore.setStatus(lease, { kind: "failed", error: o.error }))
    .exhaustive();

/**
 * What one worker pass left a run as (INV-4 sibling): `continuing` keeps its
 * custody; `handed-over` does too, and needs another pass; `ended` is handed to
 * the lifecycle's `endRun` exactly once. A typed infrastructure error is none
 * of these: the queue retries the pass.
 */
type ProcessRunOutcome =
  | { readonly kind: "continuing" }
  | { readonly kind: "handed-over" }
  | { readonly kind: "deferred"; readonly reason: string; readonly delayMs: number }
  | { readonly kind: "ended"; readonly ending: HitlRunEnding; readonly circuitFailure?: boolean };

const CONTINUING: ProcessRunOutcome = { kind: "continuing" };
const HANDED_OVER: ProcessRunOutcome = { kind: "handed-over" };
const endedAs = (outcome: HitlRunEnding["outcome"]): ProcessRunOutcome => ({ kind: "ended", ending: { outcome } });

const processOutcomeOf = (outcome: SettledRunOutcome): ProcessRunOutcome =>
  match(outcome)
    .returnType<ProcessRunOutcome>()
    .with({ kind: "completed" }, () => endedAs("completed"))
    .with({ kind: "failed" }, () => endedAs("failed"))
    .with({ kind: "suspended" }, { kind: "awaiting-reauthorization" }, () => CONTINUING)
    .exhaustive();

/** A failed settlement carries whether it counts toward the DAG's circuit breaker (ADR-0112). */
const settledOutcomeOf = (outcome: SettledRunOutcome): ProcessRunOutcome =>
  outcome.kind === "failed"
    ? {
        kind: "ended",
        ending: { outcome: "failed" },
        circuitFailure: classifyFrameworkError(outcome.error).countsAsCircuitFailure,
      }
    : processOutcomeOf(outcome);

/** Run/resume the DAG for an already-marked-running record under the live lease. */
const executeRun = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunRecord,
  job: RunStoreJob,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const { decisions, notifier, executor, logger } = ctx;
  const runId = lease.runId;
  const onHumanReview = makeOnHumanReview({
    decisions,
    notifier,
    runId,
    dagId: record.dagId,
    ownerTeam: record.ownerTeam,
    executesAs: actingPrincipalOf(record),
    hostWindow: ctx.runTtl,
    job,
    logger,
  });
  // ADR-0060: the decision is consumed only once the post-gate checkpoint is
  // durable, so a crash mid-resume re-reads it instead of losing the approval.
  const onDecisionConsumed = makeOnDecisionConsumed({ decisions, runId, logger });

  const result = await executor.run({
    runId,
    dagId: record.dagId,
    input: record.input,
    authority: boundFromRecord(record),
    signal: lease.signal,
    handover: lease.handover,
    job,
    onHumanReview,
    onDecisionConsumed,
  });

  if (lease.signal.aborted) return err({ kind: "run-lease-lost", runId });

  // Infrastructure failures detected before a run outcome exists remain
  // retryable. Post-transition checkpoint failures arrive as a failed run
  // outcome instead, because replaying the prior checkpoint is unsafe.
  return result.ok ? settleSlice(ctx, lease, record, job, result.value) : result;
};

/**
 * A parked run whose window has closed (FR-027): settled failed, audited
 * `expired` once after that write, and ended. A parked run holding no
 * delegated authority settles as the invariant breach instead, not audited.
 */
const expireParkedRun = async (
  ctx: Pick<ExecuteCtx, "runStore" | "audit" | "logger">,
  lease: RunLease,
  record: RunMetadata,
  status: AwaitingReauthorizationStatus,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const delegated = delegatedRunOf(record);
  if (delegated === undefined) {
    logWithoutThrowing(ctx.logger, "error", `hitl: ${AWAITING_WITHOUT_DELEGATION} — settling it failed`, { runId: lease.runId });
    const settled = await ctx.runStore.setStatus(lease, { kind: "failed", error: PARKED_WITHOUT_DELEGATION_FAILURE });
    return settled.ok ? ok(endedAs("failed")) : settled;
  }
  const settled = await ctx.runStore.setStatus(lease, { kind: "failed", error: reauthorizationExpiredFailure(delegated.authority, status) });
  if (!settled.ok) return settled;
  auditReauthorization(ctx, lease.runId, { outcome: "expired" });
  return ok(endedAs("failed"));
};

/** The review closed undecided: settled failed and logged. The caller tells those who were asked. */
const expireReview = async (
  { runStore, logger }: Pick<ExecuteCtx, "runStore" | "logger">,
  lease: RunLease,
  { dagId }: RunMetadata,
  nodeId: NodeId,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const { runId } = lease;
  const settled = await runStore.setStatus(lease, { kind: "failed", error: frameworkError.reviewExpired(nodeId) });
  if (!settled.ok) return settled;
  logWithoutThrowing(logger, "warn", "hitl: nobody decided the review in time — the run ended", { runId, dagId, nodeId });
  return ok(endedAs("failed"));
};

const settlePark = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunMetadata,
  status: AwaitingReauthorizationStatus,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;
  const delegated = delegatedRunOf(record);
  const view = delegated === undefined ? undefined : reauthorizationViewOf(delegated, presenterAt(ctx, now.value));
  if (view === undefined || view.window === "closed") return expireParkedRun(ctx, lease, record, status);
  const settled = await settleRunOutcome(ctx.runStore, lease, status);
  if (!settled.ok) return settled;
  await notifyReauthorization(ctx, record, status, view);
  return ok(processOutcomeOf(status));
};

/** The window this park actually gets, stored so the supervisor closes at the tenant's deadline (ADR-0144, amended). */
const parkedWithWindow = (status: SuspendedStatus, hostWindow: DurationMs): SuspendedStatus => {
  const reviewWindowMs = asReviewWindowMs(reviewWindowOf(hostWindow, status.decideWithinMs));
  return reviewWindowMs === undefined ? status : { ...status, reviewWindowMs };
};

/** Persist what a slice settled as: a rejected gate's `ApprovalRecord` first, then the status, then the reject's decision cleared. */
const settleSlice = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunMetadata,
  job: RunStoreJob,
  outcome: RunExecOutcome,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  if (outcome.kind === "handed-over") return ok(HANDED_OVER);
  if (outcome.kind === "awaiting-reauthorization") return settlePark(ctx, lease, record, outcome);
  const rejectedAt = rejectedGateOf(outcome);
  if (rejectedAt !== undefined) {
    // The reject's ApprovalRecord first: a pass that dies after it and before
    // the terminal status re-runs, re-reads the same decision and records it once.
    const recorded = await job.recordRejection(rejectedAt);
    if (!recorded.ok) return recorded;
  }
  const settledOutcome = outcome.kind === "suspended" ? parkedWithWindow(outcome, ctx.runTtl) : outcome;
  const settled = await settleRunOutcome(ctx.runStore, lease, settledOutcome);
  if (!settled.ok) return settled;
  // A status poll discloses only what `discloseFrameworkError` allows (#59): the detail is logged here, once.
  if (settledOutcome.kind === "failed") discloseAndLogFrameworkError(ctx.logger, "hitl: run failed", record, settledOutcome.error);
  if (rejectedAt !== undefined) await clearRejectedDecision(ctx, lease.runId, rejectedAt);
  return ok(settledOutcomeOf(settledOutcome));
};

const rejectedGateOf = (outcome: SettledRunOutcome): NodeId | undefined =>
  outcome.kind === "failed" && outcome.error.kind === "rejected" ? outcome.error.nodeId : undefined;

/** Logged, never raised: the run already ended, and a decision left for a terminal run resolves nothing. */
const clearRejectedDecision = async (ctx: ExecuteCtx, runId: RunId, nodeId: NodeId): Promise<void> => {
  const cleared = await ctx.decisions.clear(runId, nodeId);
  if (!cleared.ok) {
    logWithoutThrowing(ctx.logger, "error", "hitl: rejected decision cleanup failed after the run failed", {
      runId,
      nodeId,
      error: cleared.error.kind,
    });
  }
};

/** What a worker slice does with a run in each LC-2 state. */
type Slice =
  | { readonly kind: "execute" }
  | { readonly kind: "ignore"; readonly warning: string }
  | { readonly kind: "expire"; readonly status: AwaitingReauthorizationStatus }
  | { readonly kind: "resume-review" }
  | { readonly kind: "close-review"; readonly nodeId: NodeId };

const sliceOf = (record: RunMetadata, hostWindow: DurationMs, nowMs: EpochMs): Slice =>
  match(record.status)
    .with({ kind: "queued" }, { kind: "running" }, { kind: "reauthorized" }, (): Slice => ({ kind: "execute" }))
    .with({ kind: "suspended" }, ({ nodeId }): Slice =>
      reviewWindowClosed(record, hostWindow, nowMs) ? { kind: "close-review", nodeId } : { kind: "resume-review" },
    )
    .with({ kind: "completed" }, { kind: "failed" }, { kind: "cancelled" }, (): Slice => ({
      kind: "ignore",
      warning: "hitl: processRun for terminal run — ignoring",
    }))
    // Parked: while its window is open only its initiator's re-authorization
    // moves it on, so a spurious wake does nothing; once closed, the wake expires it.
    .with({ kind: "awaiting-reauthorization" }, (status): Slice =>
      reauthorizationWindowOpen(record, nowMs)
        ? { kind: "ignore", warning: "hitl: processRun for a run awaiting re-authorization — ignoring" }
        : { kind: "expire", status },
    )
    .exhaustive();

interface SliceSlot {
  readonly token: AcquireToken | undefined;
  readonly permit: CircuitPermit | undefined;
  readonly circuitConfig: CircuitConfig | undefined;
}

type SliceAdmission =
  | { readonly kind: "admitted"; readonly slot: SliceSlot }
  | { readonly kind: "deferred"; readonly reason: string; readonly delayMs: number };

const DEFAULT_DEFER_DELAY_MS = 1000;
const DEFAULT_COOLDOWN_MS = 30_000;

/**
 * A durable slice takes the same global/per-DAG concurrency slot and circuit
 * permit as a synchronous run (FR-050/FR-051), so a DAG declaring `maxConcurrent: 1`
 * cannot run four slices under `HITL_WORKER_CONCURRENCY`.
 */
const admitSlice = (ctx: ExecuteCtx, dagId: DagId, now: number): SliceAdmission => {
  let token: AcquireToken | undefined;
  if (ctx.concurrency !== undefined) {
    const taken = acquire(ctx.concurrency.get(), dagId, now);
    if (!taken.ok) {
      return {
        kind: "deferred",
        reason: taken.error.kind === "global-at-capacity" ? "global concurrency at capacity" : `DAG concurrency at capacity for '${dagId}'`,
        delayMs: ctx.deferDelayMs ?? DEFAULT_DEFER_DELAY_MS,
      };
    }
    ctx.concurrency.set(taken.value.state);
    token = taken.value.token;
  }
  if (ctx.circuit === undefined) {
    return { kind: "admitted", slot: { token, permit: undefined, circuitConfig: undefined } };
  }
  const circuitConfig = ctx.circuitConfigOf?.(dagId) ?? DEFAULT_CIRCUIT_CONFIG;
  const checked = checkCircuit(ctx.circuit, dagId, now, circuitConfig);
  if (!checked.allowed) {
    if (token !== undefined && ctx.concurrency !== undefined) {
      ctx.concurrency.set(release(ctx.concurrency.get(), token));
    }
    return {
      kind: "deferred",
      reason: "circuit open",
      delayMs: circuitConfig.cooldownMs ?? DEFAULT_COOLDOWN_MS,
    };
  }
  return { kind: "admitted", slot: { token, permit: checked.permit, circuitConfig } };
};

/** Resolve the breaker permit before freeing the slot, so a waiter sees the updated breaker. */
const releaseSlot = (ctx: ExecuteCtx, slot: SliceSlot, failed: boolean, now: number): void => {
  if (slot.permit !== undefined) {
    if (failed) markFailure(slot.permit, now, slot.circuitConfig ?? DEFAULT_CIRCUIT_CONFIG);
    else markSuccess(slot.permit, now);
  }
  if (slot.token !== undefined && ctx.concurrency !== undefined) {
    ctx.concurrency.set(release(ctx.concurrency.get(), slot.token));
  }
};

/** Mark the run running and execute it from its checkpoint, unless the host is already handing over. */
const startSlice = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunRecord,
  nowMs: EpochMs,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const { runStore, logger } = ctx;
  const { runId } = lease;
  if (lease.handover.aborted) return ok(HANDED_OVER);
  const admitted = admitSlice(ctx, record.dagId, nowMs);
  if (admitted.kind === "deferred") return ok(admitted);
  let failed = false;
  try {
    // Fail closed: the running write proves writability and lease ownership before any side effect.
    const marked = await runStore.setStatus(lease, { kind: "running" });
    if (!marked.ok) {
      failed = true;
      return marked;
    }

    const jobLikeResult = makeRunStoreJobLike(runStore, lease, record);
    if (!jobLikeResult.ok) {
      // A corrupt checkpoint will not heal on retry: settle failed and end it.
      logWithoutThrowing(logger, "error", "hitl: corrupt checkpoint — settling run failed", {
        runId,
        error: jobLikeResult.error.kind,
      });
      failed = true;
      const settled = await runStore.setStatus(lease, { kind: "failed", error: asRunFailure(jobLikeResult.error) });
      return settled.ok ? ok(endedAs("corrupt-checkpoint")) : settled;
    }
    const executed = await executeRun(ctx, lease, record, jobLikeResult.value);
    if (!executed.ok) {
      failed = true;
      return executed;
    }
    if (executed.value.kind === "ended") failed = executed.value.circuitFailure === true;
    return executed;
  } catch (thrown) {
    failed = true;
    throw thrown;
  } finally {
    releaseSlot(ctx, admitted.slot, failed, nowMs);
  }
};

/**
 * A wake can come without a decision: a stopping host's, or a retried one. Running
 * the gate again would only park the run again, and an approval naming no gate that
 * arrives meanwhile would be refused. A decision written after this read brings its
 * own wake. A stored decision nobody can read is left to the gate, which reports it.
 */
const resumeReview = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunRecord,
  nowMs: EpochMs,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const work = await runHasWork(ctx.decisions, record, { nowMs, hostWindow: ctx.runTtl });
  if (!work.ok && work.error.kind !== "internal-invariant-violated") return work;
  return work.ok && !work.value ? ok(CONTINUING) : startSlice(ctx, lease, record, nowMs);
};

/** Closed before it is judged: a decision recorded first is resumed on, and none can be recorded after. */
const closeReview = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunRecord,
  nodeId: NodeId,
  nowMs: EpochMs,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  const closed = await ctx.decisions.close(lease.runId, nodeId);
  if (!closed.ok) return closed;
  return closed.value === "decided" ? startSlice(ctx, lease, record, nowMs) : expireReview(ctx, lease, record, nodeId);
};

const processLeasedRun = async (ctx: ExecuteCtx, lease: RunLease): Promise<Result<ProcessRunOutcome, HostError>> => {
  const { runStore, logger } = ctx;
  const runId = lease.runId;
  if (lease.signal.aborted) return err({ kind: "run-lease-lost", runId });
  const fetched = await runStore.get(runId);
  if (!fetched.ok) return fetched;
  const record = fetched.value;
  if (record === null) {
    // A stale enqueue: nothing to run, but whatever the evicted run still held is released.
    logWithoutThrowing(logger, "warn", "hitl: processRun for unknown run — ending it as evicted", { runId });
    return ok(endedAs("record-evicted"));
  }
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;

  return match(sliceOf(record, ctx.runTtl, now.value))
    .returnType<Promise<Result<ProcessRunOutcome, HostError>>>()
    .with({ kind: "execute" }, () => startSlice(ctx, lease, record, now.value))
    .with({ kind: "ignore" }, async ({ warning }) => {
      logWithoutThrowing(logger, "warn", warning, { runId, status: record.status.kind });
      return ok(CONTINUING);
    })
    .with({ kind: "expire" }, ({ status }) => expireParkedRun(ctx, lease, record, status))
    .with({ kind: "resume-review" }, () => resumeReview(ctx, lease, record, now.value))
    .with({ kind: "close-review" }, ({ nodeId }) => closeReview(ctx, lease, record, nodeId, now.value))
    .exhaustive();
};

const abandonedFailure = (thrown: unknown): FrameworkError => ({
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `host run processing abandoned: ${safeErrorMessage(thrown)}`,
});

/**
 * IN-9: a pass that threw past every port's typed error channel is a contract
 * violation. The run is settled `failed` best effort and ended
 * `processing-abandoned`; the throw is logged, never rethrown (the queue would
 * only replay it).
 */
const abandonProcessing = async (ctx: ExecuteCtx, lease: RunLease, thrown: unknown): Promise<Result<ProcessRunOutcome, HostError>> => {
  const runId = lease.runId;
  logWithoutThrowing(ctx.logger, "error", "hitl: run processing threw — abandoning the run", { runId, error: safeErrorMessage(thrown) });
  const settled = await failureOfCall(() => ctx.runStore.setStatus(lease, { kind: "failed", error: abandonedFailure(thrown) }));
  if (settled !== undefined) {
    logWithoutThrowing(ctx.logger, "error", "hitl: abandoned run could not be settled failed", { runId, error: settled });
  }
  return ok(endedAs("processing-abandoned"));
};

export const processRun = async (ctx: ProcessCtx, lease: RunLease): Promise<Result<void, HostError>> => {
  const processed = await processLeasedRun(ctx, lease).catch((thrown: unknown) => abandonProcessing(ctx, lease, thrown));
  if (!processed.ok) return processed;
  if (processed.value.kind === "deferred") {
    logWithoutThrowing(ctx.logger, "info", "hitl: run deferred by execution admission", {
      runId: lease.runId,
      reason: processed.value.reason,
      delayMs: processed.value.delayMs,
    });
    return ctx.runQueue.enqueue(lease.runId, { delayMs: processed.value.delayMs });
  }
  if (processed.value.kind === "handed-over") {
    logWithoutThrowing(ctx.logger, "info", "hitl: host stopping — handing the run over to another host", { runId: lease.runId });
    return ctx.runQueue.enqueue(lease.runId);
  }
  if (processed.value.kind === "ended") {
    const { ending } = processed.value;
    await ctx.runAuthority.endRun(lease.runId, ending);
    if (ending.outcome !== "completed") await notifyFailedRun(ctx, lease.runId);
  }
  return ok(undefined);
};
