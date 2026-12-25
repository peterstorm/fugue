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
 * A record parked awaiting re-authorization while holding no delegated
 * authority is an internal invariant breach wherever it is reached: refused on
 * poll, approval and presentation, and settled failed as that breach when
 * woken, never audited as an expired window.
 */

import { match } from "ts-pattern";
import { err, EXECUTOR_NODE_ID, ok, safeErrorMessage } from "@fuguejs/framework";
import type { FrameworkError, NodeId, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type {
  AwaitingReauthorizationStatus,
  HitlRunEnding,
  NoticedReauthorizationStatus,
  ReauthorizationView,
} from "../domain/delegated-custody-contract.js";
import type { EpochMs } from "../domain/primitives.js";
import type { UserDelegatedAuthority } from "../domain/run-authority-contract.js";
import { boundFromRecord } from "../domain/bound-authority.js";
import type { RunExecOutcome, RunLease, RunStorePort } from "./ports.js";
import type { ReauthorizationNotice, RunMetadata, RunRecord } from "./types.js";
import { actingPrincipalOf, delegatedRunOf, reauthorizationViewOf, reauthorizationWindowOpen } from "./run-view.js";
import { createDeliveredDecisions, makeRunStoreJobLike } from "./run-store-job.js";
import type { DeliveredDecisions, RunStoreJob } from "./run-store-job.js";
import { makeOnDecisionConsumed, makeOnHumanReview } from "./human-review-hook.js";
import { discloseAndLogFrameworkError, logWithoutThrowing } from "../diagnostic-logging.js";
import { auditReauthorization, AWAITING_WITHOUT_DELEGATION, presenterAt, readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";

type ExecuteCtx = Pick<HitlRunContext, "runStore" | "decisions" | "notifier" | "executor" | "clock" | "delegatedAudience" | "audit" | "logger">;
type ProcessCtx = ExecuteCtx & Pick<HitlRunContext, "runAuthority">;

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

/** The notice never names the claims challenge (ADR-0111). */
const noticedStatusOf = ({ kind, nodeId, capability, reason }: AwaitingReauthorizationStatus): NoticedReauthorizationStatus => ({
  kind,
  nodeId,
  capability,
  reason,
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

/** How a best-effort port call failed (Err kind or a throw's safe message), or `undefined` when it succeeded. */
const failureOfCall = (call: () => Promise<Result<unknown, { readonly kind: string }>>): Promise<string | undefined> =>
  Promise.resolve()
    .then(call)
    .then(
      (result): string | undefined => (result.ok ? undefined : result.error.kind),
      (thrown: unknown): string => safeErrorMessage(thrown),
    );

const settleRunOutcome = (
  runStore: RunStorePort,
  lease: RunLease,
  outcome: RunExecOutcome,
): Promise<Result<void, HostError>> =>
  match(outcome)
    .with({ kind: "completed" }, (o) =>
      runStore.setStatus(lease, { kind: "completed", output: o.output }))
    // The job handle already persisted the checkpoint on suspend.
    .with({ kind: "suspended" }, (o) =>
      runStore.setStatus(lease, { kind: "suspended", nodeId: o.nodeId, prompt: o.prompt }))
    // Parked for its initiator's re-authorization (AD-13): the custody stays.
    .with({ kind: "awaiting-reauthorization" }, (o) => runStore.setStatus(lease, o))
    .with({ kind: "failed" }, (o) =>
      runStore.setStatus(lease, { kind: "failed", error: o.error }))
    .exhaustive();

/**
 * What one worker pass left a run as (INV-4 sibling): `continuing` keeps its
 * custody; `ended` is handed to the lifecycle's `endRun` exactly once. A typed
 * infrastructure error is neither: the queue retries the pass.
 */
type ProcessRunOutcome =
  | { readonly kind: "continuing" }
  | { readonly kind: "ended"; readonly ending: HitlRunEnding };

const CONTINUING: ProcessRunOutcome = { kind: "continuing" };
const endedAs = (outcome: HitlRunEnding["outcome"]): ProcessRunOutcome => ({ kind: "ended", ending: { outcome } });

const processOutcomeOf = (outcome: RunExecOutcome): ProcessRunOutcome =>
  match(outcome)
    .returnType<ProcessRunOutcome>()
    .with({ kind: "completed" }, () => endedAs("completed"))
    .with({ kind: "failed" }, () => endedAs("failed"))
    .with({ kind: "suspended" }, { kind: "awaiting-reauthorization" }, () => CONTINUING)
    .exhaustive();

/** Run/resume the DAG for an already-marked-running record under the live lease. */
const executeRun = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunRecord,
  job: RunStoreJob,
  delivered: DeliveredDecisions,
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
    delivered,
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

/** Best effort: a failed delivery is logged and the run stays parked (its view still says what to present). */
const notifyReauthorization = async (
  ctx: Pick<ExecuteCtx, "notifier" | "logger">,
  record: RunMetadata,
  status: AwaitingReauthorizationStatus,
  view: Extract<ReauthorizationView, { readonly window: "open" }>,
): Promise<void> => {
  const notice: ReauthorizationNotice = {
    kind: "reauthorization-required",
    runId: record.runId,
    dagId: record.dagId,
    ownerTeam: record.ownerTeam,
    status: noticedStatusOf(status),
    view,
  };
  const failure = await failureOfCall(() => ctx.notifier.notify(notice));
  if (failure !== undefined) {
    logWithoutThrowing(ctx.logger, "error", "hitl: re-authorization notice delivery failed — the run stays parked", {
      runId: record.runId,
      error: failure,
    });
  }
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

/** Persist what a slice settled as: a rejected gate's `ApprovalRecord` first, then the status, then the reject's decision cleared. */
const settleSlice = async (
  ctx: ExecuteCtx,
  lease: RunLease,
  record: RunMetadata,
  job: RunStoreJob,
  outcome: RunExecOutcome,
): Promise<Result<ProcessRunOutcome, HostError>> => {
  if (outcome.kind === "awaiting-reauthorization") return settlePark(ctx, lease, record, outcome);
  const rejectedAt = rejectedGateOf(outcome);
  if (rejectedAt !== undefined) {
    // The reject's ApprovalRecord first: a pass that dies after it and before
    // the terminal status re-runs, re-reads the same decision and records it once.
    const recorded = await job.recordRejection(rejectedAt);
    if (!recorded.ok) return recorded;
  }
  const settled = await settleRunOutcome(ctx.runStore, lease, outcome);
  if (!settled.ok) return settled;
  // A status poll discloses only what `discloseFrameworkError` allows (#59): the detail is logged here, once.
  if (outcome.kind === "failed") discloseAndLogFrameworkError(ctx.logger, "hitl: run failed", record, outcome.error);
  if (rejectedAt !== undefined) await clearRejectedDecision(ctx, lease.runId, rejectedAt);
  return ok(processOutcomeOf(outcome));
};

const rejectedGateOf = (outcome: RunExecOutcome): NodeId | undefined =>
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
  | { readonly kind: "expire"; readonly status: AwaitingReauthorizationStatus };

const sliceOf = (record: RunMetadata, nowMs: EpochMs): Slice =>
  match(record.status)
    .with({ kind: "queued" }, { kind: "running" }, { kind: "suspended" }, { kind: "reauthorized" }, (): Slice => ({ kind: "execute" }))
    .with({ kind: "completed" }, { kind: "failed" }, (): Slice => ({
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

  const slice = sliceOf(record, now.value);
  if (slice.kind === "ignore") {
    logWithoutThrowing(logger, "warn", slice.warning, { runId, status: record.status.kind });
    return ok(CONTINUING);
  }
  if (slice.kind === "expire") return expireParkedRun(ctx, lease, record, slice.status);

  // Fail closed: the running write proves writability and lease ownership before any side effect.
  const marked = await runStore.setStatus(lease, { kind: "running" });
  if (!marked.ok) return marked;

  // The review hook delivers a decision; the job records it with the checkpoint past its gate (FR-028).
  const delivered = createDeliveredDecisions();
  const jobLikeResult = makeRunStoreJobLike(runStore, lease, record, delivered);
  if (!jobLikeResult.ok) {
    // A corrupt checkpoint will not heal on retry: settle failed and end it.
    logWithoutThrowing(logger, "error", "hitl: corrupt checkpoint — settling run failed", {
      runId,
      error: jobLikeResult.error.kind,
    });
    const settled = await runStore.setStatus(lease, { kind: "failed", error: asRunFailure(jobLikeResult.error) });
    return settled.ok ? ok(endedAs("corrupt-checkpoint")) : settled;
  }
  return executeRun(ctx, lease, record, jobLikeResult.value, delivered);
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
  if (processed.value.kind === "ended") await ctx.runAuthority.endRun(lease.runId, processed.value.ending);
  return ok(undefined);
};
