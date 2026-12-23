/**
 * HITL run service (ADR-0060) — the durable-requeue engine, provider-agnostic:
 * start, process (the worker handler), approve (FR-028), re-authorize (AD-13),
 * reconcile and poll durable runs.
 *
 * A park (AD-13): a slice parked for its delegated credential settles
 * `awaiting-reauthorization`, keeping a refusal's claims challenge for the
 * run's view only (ADR-0111), and notifies its owner team once while the window
 * (until the run deadline) is open; a park or wake past the window settles the
 * run failed{authority-unavailable{reauthorization-required}}, audited `expired`
 * once, and ends it.
 *
 * INV-4 sibling: the run-authority lifecycle owns custody release; this service
 * releases nothing itself. INV-7: custody is re-established only through the
 * run store's `markReauthorized`.
 *
 * A record parked awaiting re-authorization while holding no delegated
 * authority is an internal invariant breach wherever it is reached: refused on
 * poll, approval and presentation, and settled failed as that breach when
 * woken, never audited as an expired window.
 */

import { match } from "ts-pattern";
import type { RunId, NodeId, FrameworkError } from "@fuguejs/framework";
import { ok, err, EXECUTOR_NODE_ID, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError, RetryAfterSeconds } from "../domain/host-error.js";
import { formatHostError, internalInvariantViolated, retryAfterSeconds, tenantOverQuota } from "../domain/host-error.js";
import type { TenantId } from "../domain/tenant.js";
import type { AgentClientId, AuthIdentity } from "../domain/auth.js";
import type {
  AwaitingReauthorizationStatus,
  DelegatedAudienceAnswer,
  DelegationReauthorizationOutcome,
  EstablishForRecordFailure,
  HitlRunEnding,
  NoticedReauthorizationStatus,
  ReauthorizationView,
  RunAuthorityLifecycle,
  VerifyReauthorizationFn,
} from "../domain/delegated-custody-contract.js";
import type {
  AdmittedRun,
  BoundAuthority,
  DelegatedHeader,
  DurationMs,
  EpochMs,
  RunAuthorityIdentity,
  UserDelegatedAuthority,
} from "../domain/run-authority-contract.js";
import { boundFromRecord } from "../domain/bound-authority.js";
import { delegatedBoundOf } from "../domain/run-authority.js";
import { epochMsOf } from "../domain/duration.js";
import type { LogPort } from "../ports.js";
import type {
  RunStorePort,
  RunQueuePort,
  DecisionStorePort,
  HumanReviewNotifierPort,
  RunExecutorPort,
  RunExecOutcome,
  RunLease,
  ReauthorizationMark,
} from "./ports.js";
import { tryRunTimestampMs } from "./types.js";
import type {
  DecideAttempt,
  UnauthorizedAttempt,
  UnknownRunAttempt,
  ApprovalRequest,
  DecisionAttemptOutcome,
  DecisionGate,
  QueuedRunRecord,
  ReauthorizationNotice,
  RunMetadata,
  RunRecord,
  RunTimestampMs,
  RunView,
} from "./types.js";
import { actingPrincipalOf, delegatedRunOf, reauthorizationViewOf, reauthorizationWindowOpen, runViewOf } from "./run-view.js";
import type { ReauthorizationPresenter } from "./run-view.js";
import { createDeliveredDecisions, makeRunStoreJobLike } from "./run-store-job.js";
import type { DeliveredDecisions, RunStoreJob } from "./run-store-job.js";
import { makeOnHumanReview, makeOnDecisionConsumed } from "./human-review-hook.js";
import {
  approvalAttemptOf,
  approvalAuditOf,
  classifyDecisionAttempt,
  decisionOf,
  requestApproverOf,
  unknownRunAttemptOf,
} from "./decision.js";
import { approverDisplayOf } from "./approval-display.js";
import { readReview } from "./review.js";
import type { ReviewAnswer } from "./review.js";
import type { AttemptResolution } from "./decision.js";
import { discloseAndLogFrameworkError, logWithoutThrowing } from "../diagnostic-logging.js";

/**
 * What the service needs of the run-authority owner (AD-13, INV-4 sibling).
 * `delegatedAudience` (INV-5 sibling) is what a parked run's view and notice name.
 */
export type HitlRunAuthority = {
  readonly lifecycle: Pick<RunAuthorityLifecycle, "establishForRecord" | "endRun" | "reauthorize">;
  readonly verifyReauthorization: VerifyReauthorizationFn;
  readonly delegatedAudience: (agent: AgentClientId) => DelegatedAudienceAnswer;
};

interface HitlRunServiceDeps {
  readonly runStore: RunStorePort;
  readonly runQueue: RunQueuePort;
  readonly decisions: DecisionStorePort;
  readonly notifier: HumanReviewNotifierPort;
  readonly executor: RunExecutorPort;
  readonly clock: () => number;
  readonly runAuthority: HitlRunAuthority;
  /** The establishment window of a durable run: its record's retention (`HITL_RUN_TTL_SEC`). */
  readonly runTtl: DurationMs;
  /** The worker's own tenant (ADR-0074), named by its `tenant-over-quota` refusal: no cross-tenant leak. */
  readonly tenant: TenantId;
  /** Per-tenant ceiling on outstanding (non-terminal) HITL runs (ADR-0074); unset is unlimited. */
  readonly maxQueuedRuns?: number;
  /** Retry-After (seconds) on the `tenant-over-quota` refusal; default `DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS`. */
  readonly retryAfterSeconds?: number;
  readonly logger?: LogPort;
  /** The audit channel for hitl-decision records (FR-028); defaults to `logger`. */
  readonly audit?: LogPort;
}

declare const __maxQueuedRunsBrand: unique symbol;
/** A queue-depth ceiling: a non-negative safe integer (`0` refuses every durable start). */
export type MaxQueuedRuns = number & {
  readonly [__maxQueuedRunsBrand]: "MaxQueuedRuns";
};

/** A negative, fractional or non-finite ceiling throws `RangeError`. */
export const maxQueuedRuns = (value: number): MaxQueuedRuns => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("maxQueuedRuns must be a non-negative safe integer");
  }
  return value as MaxQueuedRuns;
};

/** The queue-depth admission policy (ADR-0074), resolved once at construction; `unlimited` never reads the active-run count. */
export type QueuedRunAdmission =
  | { readonly kind: "unlimited" }
  | {
      readonly kind: "bounded";
      readonly tenant: TenantId;
      readonly maxQueuedRuns: MaxQueuedRuns;
      readonly retryAfterSeconds: RetryAfterSeconds;
    };

/** Retry-After (seconds) advertised on `tenant-over-quota` when none is configured. */
export const DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS = 5;

/** Parses here, so a malformed ceiling or Retry-After throws `RangeError` at composition, not at the first start. */
export const queuedRunAdmission = (
  deps: Pick<HitlRunServiceDeps, "tenant" | "maxQueuedRuns" | "retryAfterSeconds">,
): QueuedRunAdmission =>
  deps.maxQueuedRuns === undefined
    ? { kind: "unlimited" }
    : {
        kind: "bounded",
        tenant: deps.tenant,
        maxQueuedRuns: maxQueuedRuns(deps.maxQueuedRuns),
        retryAfterSeconds: retryAfterSeconds(deps.retryAfterSeconds ?? DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS),
      };

/** Admit while the tenant's outstanding run count is below its ceiling. */
export const decideQueuedRunAdmission = (
  policy: Extract<QueuedRunAdmission, { readonly kind: "bounded" }>,
  activeRuns: number,
): Result<void, HostError> =>
  activeRuns >= policy.maxQueuedRuns
    ? err(tenantOverQuota(policy.tenant, policy.retryAfterSeconds))
    : ok(undefined);

/** The injected collaborators with every construction-time default applied; each step picks the slice it uses. */
interface HitlRunContext {
  readonly runStore: RunStorePort;
  readonly runQueue: RunQueuePort;
  readonly decisions: DecisionStorePort;
  readonly notifier: HumanReviewNotifierPort;
  readonly executor: RunExecutorPort;
  readonly clock: () => number;
  readonly runAuthority: HitlRunAuthority["lifecycle"];
  readonly verifyReauthorization: VerifyReauthorizationFn;
  readonly delegatedAudience: HitlRunAuthority["delegatedAudience"];
  readonly runTtl: DurationMs;
  readonly admission: QueuedRunAdmission;
  readonly logger: LogPort | undefined;
  readonly audit: LogPort | undefined;
}

type WakeupCtx = Pick<HitlRunContext, "runQueue" | "logger">;
type ExecuteCtx = Pick<HitlRunContext, "runStore" | "decisions" | "notifier" | "executor" | "clock" | "delegatedAudience" | "audit" | "logger">;
type ProcessCtx = ExecuteCtx & Pick<HitlRunContext, "runAuthority">;
type StartCtx = Pick<HitlRunContext, "runStore" | "runQueue" | "executor" | "clock" | "runAuthority" | "runTtl" | "admission" | "logger">;
type ViewCtx = Pick<HitlRunContext, "runStore" | "clock" | "delegatedAudience">;
type PollCtx = ViewCtx & Pick<HitlRunContext, "logger">;
type ApprovalCtx = ViewCtx & Pick<HitlRunContext, "decisions" | "runQueue" | "audit" | "logger">;
type ReauthorizeCtx = Pick<HitlRunContext, "runStore" | "runQueue" | "runAuthority" | "verifyReauthorization" | "audit" | "logger">;
type ReconcileCtx = Pick<HitlRunContext, "runStore" | "decisions" | "runQueue" | "clock" | "delegatedAudience" | "logger">;
type InspectCtx = Pick<HitlRunContext, "runStore" | "decisions" | "clock" | "logger">;

/**
 * What one approval attempt came to (FR-028), with the run as the attempt read
 * it. An attempt at a run the store does not hold is `run-unknown` whatever
 * approver it named (a refusal needs a team to refuse against); its audit
 * record keeps the outcome the attempt came to.
 */
export type ApprovalAnswer =
  | { readonly outcome: Extract<DecisionAttemptOutcome, "accepted" | "duplicate" | "not-pending" | "unauthorized">; readonly view: RunView }
  | { readonly outcome: "run-unknown" };

const RUN_UNKNOWN: ApprovalAnswer = { outcome: "run-unknown" };

export type ReconciliationAttempt =
  | { readonly kind: "woken"; readonly runId: RunId }
  | { readonly kind: "wakeup-failed"; readonly runId: RunId; readonly error: HostError }
  | { readonly kind: "inspection-failed"; readonly runId: RunId; readonly error: HostError };

export interface HitlRunService {
  /** Seed, establish and persist an admitted run, then request its initial wakeup (best effort). */
  startRun(admitted: AdmittedRun, input: unknown): Promise<Result<{ runId: RunId }, HostError>>;
  /** Worker handler: execute/resume `runId` and fold the outcome into its status. */
  processRun(lease: RunLease): Promise<Result<void, HostError>>;
  /**
   * One approval attempt (FR-028), authorized against the run's owning team;
   * the first writer at a pending gate wins, and every decided attempt is
   * audited once. Only an infrastructure failure, which decides no outcome, is
   * an error: it is logged, since no audit record names it.
   */
  recordApproval(runId: RunId, request: ApprovalRequest): Promise<Result<ApprovalAnswer, HostError>>;
  /**
   * One re-authorization presentation for a parked run (AD-13). A run that is
   * unknown, not awaiting, or re-authorized by a concurrent presentation first
   * is `run-not-awaiting-reauthorization`. Every decided outcome is audited
   * once; an Err decides no outcome and is logged, not audited.
   */
  reauthorizeRun(runId: RunId, presentation: ReauthorizationPresentation): Promise<Result<void, HostError>>;
  /**
   * Idempotently wake queued/running/reauthorized runs and suspended runs with
   * a durable decision; a run awaiting re-authorization is woken only once its
   * window has closed, so the wake settles it failed.
   */
  reconcileActiveRuns(): Promise<Result<readonly ReconciliationAttempt[], HostError>>;
  /** A run's view (status poll) at the service clock; `ok(null)` if unknown. */
  getRun(runId: RunId): Promise<Result<RunView | null, HostError>>;
  /**
   * What a suspended run has under review, whole (ADR-0123), for a caller who
   * may decide it. Each output shown and each unauthorized caller is audited once.
   */
  readReview(runId: RunId, identity: AuthIdentity): Promise<Result<ReviewAnswer, HostError>>;
}

/** Who presents for a parked run, and the delegated header they present (parsed, never verified). */
export type ReauthorizationPresentation = { readonly identity: RunAuthorityIdentity; readonly header: DelegatedHeader };

const presenterAt = (ctx: Pick<HitlRunContext, "delegatedAudience">, nowMs: EpochMs): ReauthorizationPresenter => ({
  audienceOf: ctx.delegatedAudience,
  nowMs,
});

/** A record the view core refuses is an internal invariant breach: no admission or settle writes one. */
const runViewAt = (ctx: Pick<HitlRunContext, "delegatedAudience">, record: RunMetadata, nowMs: EpochMs): Result<RunView, HostError> => {
  const view = runViewOf(record, presenterAt(ctx, nowMs));
  return view.ok ? view : err(awaitingWithoutDelegation(view.error.runId));
};

const AWAITING_WITHOUT_DELEGATION = "a run awaiting re-authorization holds no delegated authority";

const awaitingWithoutDelegation = (runId: RunId): HostError =>
  internalInvariantViolated(AWAITING_WITHOUT_DELEGATION, { runId });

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

/** Clock adapters are untrusted I/O seams; keep both throws and bad values typed. */
const readRunTimestamp = (clock: () => number): Result<RunTimestampMs, HostError> => {
  try {
    const timestamp = tryRunTimestampMs(clock());
    return timestamp.ok
      ? timestamp
      : err({
          kind: "internal-invariant-violated",
          message: `HITL clock returned an invalid timestamp: ${timestamp.error}`,
          context: {},
        });
  } catch (error) {
    const detail = safeErrorMessage(error);
    return err({
      kind: "internal-invariant-violated",
      message: `HITL clock threw outside its port contract: ${detail}`,
      context: { error: detail },
    });
  }
};

/** How a best-effort port call failed (Err kind or a throw's safe message), or `undefined` when it succeeded. */
const failureOfCall = (call: () => Promise<Result<unknown, { readonly kind: string }>>): Promise<string | undefined> =>
  Promise.resolve()
    .then(call)
    .then(
      (result): string | undefined => (result.ok ? undefined : result.error.kind),
      (thrown: unknown): string => safeErrorMessage(thrown),
    );

const readEpochMs = (clock: () => number): Result<EpochMs, HostError> => {
  const timestamp = readRunTimestamp(clock);
  return timestamp.ok ? ok(epochMsOf(timestamp.value)) : timestamp;
};

/** The low-latency wakeup after durable acceptance; failure is non-fatal, reconciliation owns eventual delivery. */
const requestDirectWakeup = async (
  ctx: WakeupCtx,
  runId: RunId,
  failureMessage: string,
  context: Readonly<Record<string, unknown>> = {},
): Promise<void> => {
  const enqueued = await ctx.runQueue.enqueue(runId);
  if (enqueued.ok) return;
  logWithoutThrowing(ctx.logger, "error", failureMessage, {
    runId,
    ...context,
    error: enqueued.error.kind,
    message: formatHostError(enqueued.error),
  });
};

/**
 * Queue-depth admission (ADR-0074, FR-032/SC-011 for the durable path): a HITL
 * run returns 202 and continues durably, so the supervisor's request-scoped
 * `maxConcurrentRuns` slot cannot bound it. Gated after the DAG is validated
 * (an unknown DAG still 404s) and before the run is created (a refused run
 * consumes no slot).
 *
 * Soft ceiling by design: the per-tenant Redis ACL denies `eval`/Lua
 * (ADR-0067), so this is a non-atomic check-then-create; concurrent starters
 * can overshoot by at most their number, self-healing as runs settle. A
 * counter-based hard ceiling would add a counter-vs-SET invariant that drifts
 * on crashes.
 */
const admitQueuedRun = async (
  runStore: RunStorePort,
  admission: QueuedRunAdmission,
): Promise<Result<void, HostError>> => {
  if (admission.kind === "unlimited") return ok(undefined);
  const active = await runStore.countActiveRuns();
  return active.ok ? decideQueuedRunAdmission(admission, active.value) : active;
};

/**
 * The record of an admitted run, storing only the bare established authority
 * (IN-6). Runs inside `establishForRecord`, so a failed create is an abandoned
 * establishment the lifecycle releases.
 */
const persistQueuedRun = async (
  ctx: StartCtx,
  admitted: AdmittedRun,
  input: unknown,
  checkpoint: string,
  bound: BoundAuthority,
): Promise<Result<RunId, HostError>> => {
  const timestamp = readRunTimestamp(ctx.clock);
  if (!timestamp.ok) return timestamp;
  const record: QueuedRunRecord = {
    runId: bound.runId,
    dagId: admitted.dagId,
    ownerTeam: admitted.ownerTeam,
    input,
    authority: bound.authority,
    status: { kind: "queued" },
    checkpoint,
    createdAtMs: timestamp.value,
    updatedAtMs: timestamp.value,
  };

  const created = await ctx.runStore.create(record);
  if (!created.ok) return created;
  if (created.value.kind === "publication-uncertain") {
    logWithoutThrowing(ctx.logger, "error", "hitl: run creation acknowledgement was lost — treating run as accepted", {
      runId: record.runId,
      dagId: record.dagId,
    });
  }
  return ok(record.runId);
};

const startFailureOf = (failure: EstablishForRecordFailure): HostError =>
  match(failure)
    .returnType<HostError>()
    .with({ kind: "refused" }, ({ refusal }) => ({ kind: "run-authority-refused", refusal }))
    .with({ kind: "persist-failed" }, ({ error }) => error)
    .exhaustive();

const startRun = async (
  ctx: StartCtx,
  admitted: AdmittedRun,
  input: unknown,
): Promise<Result<{ runId: RunId }, HostError>> => {
  const seeded = await ctx.executor.seedCheckpoint(admitted.dagId, input);
  if (!seeded.ok) return seeded;

  const queued = await admitQueuedRun(ctx.runStore, ctx.admission);
  if (!queued.ok) return queued;

  const started = await ctx.runAuthority.establishForRecord(admitted, ctx.runTtl, (bound) =>
    persistQueuedRun(ctx, admitted, input, seeded.value, bound),
  );
  if (!started.ok) return err(startFailureOf(started.error));
  const runId = started.value;

  await requestDirectWakeup(
    ctx,
    runId,
    "hitl: run accepted but initial wakeup failed — reconciliation will retry",
  );

  return ok({ runId });
};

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

const DELEGATION_REAUTHORIZATION = "delegation-reauthorization";

const auditReauthorization = (ctx: Pick<HitlRunContext, "audit">, runId: RunId, outcome: DelegationReauthorizationOutcome): void =>
  logWithoutThrowing(ctx.audit, "info", DELEGATION_REAUTHORIZATION, { runId, ...outcome });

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

const processRun = async (ctx: ProcessCtx, lease: RunLease): Promise<Result<void, HostError>> => {
  const processed = await processLeasedRun(ctx, lease).catch((thrown: unknown) => abandonProcessing(ctx, lease, thrown));
  if (!processed.ok) return processed;
  if (processed.value.kind === "ended") await ctx.runAuthority.endRun(lease.runId, processed.value.ending);
  return ok(undefined);
};

/** The card's own node, or (HTTP) the node the run is suspended at; `undefined` when parked at no gate. */
const gateNodeOf = (gate: DecisionGate, view: RunView): NodeId | undefined => {
  if (gate.kind === "card") return gate.nodeId;
  const { status } = view.record;
  return status.kind === "suspended" ? status.nodeId : undefined;
};

/**
 * Decide one attempt at a known run (IN-20). The pending marker is the gate's
 * authority during a run's brief `running` window, so a card naming its gate
 * is written even then.
 */
const decideAtRun = async (
  ctx: Pick<ApprovalCtx, "decisions">,
  runId: RunId,
  attempt: DecideAttempt | UnauthorizedAttempt,
  view: RunView,
  decidedAtMs: EpochMs,
): Promise<Result<AttemptResolution, HostError>> => {
  if (attempt.kind === "unauthorized") return ok({ outcome: "unauthorized", attempt, view });
  const nodeId = gateNodeOf(attempt.gate, view);
  if (nodeId === undefined) return ok({ outcome: "not-pending", attempt, view });
  const resolved = await ctx.decisions.resolvePending(runId, nodeId, decisionOf(attempt, decidedAtMs));
  if (!resolved.ok) return resolved;
  const outcome = classifyDecisionAttempt(attempt, resolved.value);
  return ok({ outcome, attempt, view, nodeId });
};

const unknownRunResolutionOf = (attempt: UnknownRunAttempt | UnauthorizedAttempt): AttemptResolution =>
  attempt.kind === "unauthorized"
    ? { outcome: "unauthorized", attempt, view: undefined }
    : { outcome: "not-pending", attempt, view: undefined };

const answerOf = (resolution: AttemptResolution): ApprovalAnswer =>
  match(resolution)
    .returnType<ApprovalAnswer>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, ({ outcome, view }) => ({ outcome, view }))
    .with({ outcome: "not-pending" }, { outcome: "unauthorized" }, ({ outcome, view }) =>
      view === undefined ? RUN_UNKNOWN : { outcome, view },
    )
    .exhaustive();

const viewRun = async (ctx: ViewCtx, runId: RunId, nowMs: EpochMs): Promise<Result<RunView | null, HostError>> => {
  const fetched = await ctx.runStore.getMetadata(runId);
  if (!fetched.ok) return fetched;
  return fetched.value === null ? ok(null) : runViewAt(ctx, fetched.value, nowMs);
};

/** A failure is logged here with its detail: the HTTP surface discloses a server fault only generically. */
const getRun = async (ctx: PollCtx, runId: RunId): Promise<Result<RunView | null, HostError>> => {
  const now = readEpochMs(ctx.clock);
  const viewed = now.ok ? await viewRun(ctx, runId, now.value) : now;
  if (!viewed.ok) {
    logWithoutThrowing(ctx.logger, "error", "hitl: run status poll failed", {
      runId,
      error: viewed.error.kind,
      message: formatHostError(viewed.error),
    });
  }
  return viewed;
};

/** Stamp, load the run's view, authorize against its owning team, decide. Nothing is audited here. */
const resolveRequest = async (
  ctx: ApprovalCtx,
  runId: RunId,
  request: ApprovalRequest,
): Promise<Result<{ readonly resolution: AttemptResolution; readonly atMs: EpochMs }, HostError>> => {
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;
  const atMs = now.value;
  const fetched = await viewRun(ctx, runId, atMs);
  if (!fetched.ok) return fetched;
  const view = fetched.value;
  const decided =
    view === null
      ? ok(unknownRunResolutionOf(unknownRunAttemptOf(request)))
      : await decideAtRun(ctx, runId, approvalAttemptOf(request, view.record.ownerTeam), view, atMs);
  return decided.ok ? ok({ resolution: decided.value, atMs }) : decided;
};

const recordApproval = async (
  ctx: ApprovalCtx,
  runId: RunId,
  request: ApprovalRequest,
): Promise<Result<ApprovalAnswer, HostError>> => {
  const resolved = await resolveRequest(ctx, runId, request);
  if (!resolved.ok) {
    // No outcome was decided, so no audit record names this attempt: leave its trace here.
    logWithoutThrowing(ctx.logger, "error", "hitl: approval attempt failed before its outcome was decided — not audited", {
      runId,
      channel: request.channel,
      approver: approverDisplayOf(requestApproverOf(request)),
      error: resolved.error.kind,
    });
    return resolved;
  }
  const { resolution, atMs } = resolved.value;

  // One hitl-decision record per attempt, after its write (FR-028).
  logWithoutThrowing(ctx.audit, "info", "hitl-decision", approvalAuditOf(runId, atMs, resolution));

  if (resolution.outcome === "accepted" || resolution.outcome === "duplicate") {
    await requestDirectWakeup(
      ctx,
      runId,
      "hitl: decision recorded but resume wakeup failed — reconciliation will retry",
      { nodeId: resolution.nodeId, outcome: resolution.outcome },
    );
  }
  return ok(answerOf(resolution));
};

type ActiveRunInspection =
  | { readonly kind: "wake" }
  | { readonly kind: "skip" }
  | { readonly kind: "inspection-failed"; readonly error: HostError };

const inspectActiveRun = async (
  ctx: InspectCtx,
  runId: RunId,
  nowMs: EpochMs,
): Promise<ActiveRunInspection> => {
  const run = await ctx.runStore.get(runId);
  if (!run.ok) return { kind: "inspection-failed", error: run.error };
  if (run.value === null) {
    logWithoutThrowing(ctx.logger, "warn", "hitl: reconciliation for unknown run — skipping", { runId });
    return { kind: "skip" };
  }
  const record = run.value;
  return match(record.status)
    .returnType<Promise<ActiveRunInspection>>()
    .with({ kind: "queued" }, { kind: "running" }, { kind: "reauthorized" }, async () => ({ kind: "wake" }))
    // A parked gate wakes only once a decision is durably recorded.
    .with({ kind: "suspended" }, async ({ nodeId }) => {
      const decision = await ctx.decisions.getDecision(runId, nodeId);
      if (!decision.ok) return { kind: "inspection-failed", error: decision.error };
      return decision.value === null ? { kind: "skip" } : { kind: "wake" };
    })
    // Parked until its initiator re-authorizes; once its window closed, the wake expires it (AS-027).
    .with({ kind: "awaiting-reauthorization" }, async () =>
      reauthorizationWindowOpen(record, nowMs) ? { kind: "skip" } : { kind: "wake" },
    )
    .with({ kind: "completed" }, { kind: "failed" }, async () => ({ kind: "skip" }))
    .exhaustive();
};

const reconcileActiveRuns = async (
  ctx: ReconcileCtx,
): Promise<Result<readonly ReconciliationAttempt[], HostError>> => {
  const { runStore, runQueue, logger } = ctx;
  const active = await runStore.listActiveRunIds();
  if (!active.ok) return active;
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;

  const attempts: ReconciliationAttempt[] = [];
  for (const runId of active.value) {
    const inspection = await inspectActiveRun(ctx, runId, now.value);
    if (inspection.kind === "skip") continue;
    if (inspection.kind === "inspection-failed") {
      attempts.push({ kind: "inspection-failed", runId, error: inspection.error });
      logWithoutThrowing(logger, "error", "hitl: active-run reconciliation inspection failed", {
        runId,
        error: inspection.error.kind,
        message: formatHostError(inspection.error),
      });
      continue;
    }

    const woken = await runQueue.enqueue(runId);
    if (woken.ok) {
      attempts.push({ kind: "woken", runId });
    } else {
      attempts.push({ kind: "wakeup-failed", runId, error: woken.error });
      logWithoutThrowing(logger, "error", "hitl: active-run reconciliation wakeup failed", {
        runId,
        error: woken.error.kind,
        message: formatHostError(woken.error),
      });
    }
  }
  return ok(attempts);
};

type PresentationOutcome = Exclude<DelegationReauthorizationOutcome, { readonly outcome: "expired" }>;

const NOT_AWAITING: PresentationOutcome = { outcome: "refused", refusal: { kind: "run-not-awaiting-reauthorization" } };

/**
 * Decide one presentation (AD-13): only a run read as awaiting is considered,
 * before any verification; then verify, re-establish (nothing written), and
 * commit record and custody in one write fenced on the bytes read.
 */
const decideReauthorization = async (
  ctx: ReauthorizeCtx,
  runId: RunId,
  { identity, header }: ReauthorizationPresentation,
): Promise<Result<PresentationOutcome, HostError>> => {
  const read = await ctx.runStore.getRunVersioned(runId);
  if (!read.ok) return read;
  if (read.value === undefined || read.value.record.status.kind !== "awaiting-reauthorization") return ok(NOT_AWAITING);
  const { record, version } = read.value;
  const bound = delegatedBoundOf(record);
  if (!bound.ok) return err(awaitingWithoutDelegation(runId));
  const verified = await ctx.verifyReauthorization(bound.value, identity, header);
  if (!verified.ok) return ok({ outcome: "refused", refusal: verified.error });
  const reestablished = await ctx.runAuthority.reauthorize(bound.value, verified.value);
  if (!reestablished.ok) return ok({ outcome: "refused", refusal: reestablished.error });
  const marked = await ctx.runStore.markReauthorized(version, reestablished.value);
  return marked.ok ? ok(presentationOutcomeOf(marked.value)) : marked;
};

/** `not-current`: a concurrent presentation won, or the record ended or was evicted (409). */
const presentationOutcomeOf = (mark: ReauthorizationMark): PresentationOutcome =>
  match(mark)
    .with("marked", (): PresentationOutcome => ({ outcome: "accepted" }))
    .with("not-current", () => NOT_AWAITING)
    .with("window-closed", (): PresentationOutcome => ({ outcome: "refused", refusal: { kind: "reauthorization-window-closed" } }))
    .exhaustive();

const presentationAnswer = (runId: RunId, decided: PresentationOutcome): Result<void, HostError> => {
  if (decided.outcome === "accepted") return ok(undefined);
  const { refusal } = decided;
  return refusal.kind === "run-not-awaiting-reauthorization"
    ? err({ kind: "run-not-awaiting-reauthorization", runId })
    : err({ kind: "run-authority-refused", refusal });
};

const reauthorizeRun = async (
  ctx: ReauthorizeCtx,
  runId: RunId,
  presentation: ReauthorizationPresentation,
): Promise<Result<void, HostError>> => {
  const decided = await decideReauthorization(ctx, runId, presentation).catch(
    (thrown: unknown): Result<never, HostError> =>
      err(internalInvariantViolated("re-authorization threw outside its ports' contracts", { runId, error: safeErrorMessage(thrown) })),
  );
  if (!decided.ok) {
    // No outcome was decided, so no audit record names this call: leave its trace here.
    logWithoutThrowing(ctx.logger, "error", "hitl: re-authorization failed before its outcome was decided — not audited", {
      runId,
      error: decided.error.kind,
    });
    return decided;
  }
  auditReauthorization(ctx, runId, decided.value);
  if (decided.value.outcome === "accepted") {
    await requestDirectWakeup(ctx, runId, "hitl: run re-authorized but its resume wakeup failed — reconciliation will retry");
  }
  return presentationAnswer(runId, decided.value);
};

/**
 * One process's presentations for a run, one at a time, so a double click's
 * second presentation reads the first's commit and is refused before any
 * verification or on-behalf-of exchange. Across processes the fenced commit
 * alone decides the race.
 */
const createPerRunSequencer = (): (<T>(runId: RunId, task: () => Promise<T>) => Promise<T>) => {
  const tails = new Map<RunId, Promise<void>>();
  return (runId, task) => {
    const next = (tails.get(runId) ?? Promise.resolve()).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    tails.set(runId, tail);
    void tail.then(() => {
      if (tails.get(runId) === tail) tails.delete(runId);
    });
    return next;
  };
};

const resolveContext = (deps: HitlRunServiceDeps): HitlRunContext => ({
  runStore: deps.runStore,
  runQueue: deps.runQueue,
  decisions: deps.decisions,
  notifier: deps.notifier,
  executor: deps.executor,
  clock: deps.clock,
  runAuthority: deps.runAuthority.lifecycle,
  verifyReauthorization: deps.runAuthority.verifyReauthorization,
  delegatedAudience: deps.runAuthority.delegatedAudience,
  runTtl: deps.runTtl,
  admission: queuedRunAdmission(deps),
  logger: deps.logger,
  audit: deps.audit ?? deps.logger,
});

export const createHitlRunService = (deps: HitlRunServiceDeps): HitlRunService => {
  const ctx = resolveContext(deps);
  const sequenced = createPerRunSequencer();
  return {
    startRun: (admitted, input) => startRun(ctx, admitted, input),
    processRun: (lease) => processRun(ctx, lease),
    recordApproval: (runId, request) => recordApproval(ctx, runId, request),
    reauthorizeRun: (runId, presentation) => sequenced(runId, () => reauthorizeRun(ctx, runId, presentation)),
    reconcileActiveRuns: () => reconcileActiveRuns(ctx),
    getRun: (runId) => getRun(ctx, runId),
    readReview: (runId, identity) =>
      readReview({ ...ctx, viewRun: (id, nowMs) => viewRun(ctx, id, nowMs) }, runId, identity, readEpochMs(ctx.clock)),
  };
};
