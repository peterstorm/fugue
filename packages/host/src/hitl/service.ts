/**
 * HITL run service (ADR-0060) — the durable-requeue engine, provider-agnostic.
 *
 *   startRun       — seed an admitted run, then establish and persist its record
 *                    in one `establishForRecord`; attempt its direct wakeup,
 *                    return runId; reconciliation retries failed wakeups
 *   processRun     — the worker handler: run/resume via the executor, fold the
 *                    outcome into the run's status (completed | suspended |
 *                    awaiting-reauthorization | failed) and into one
 *                    ProcessRunOutcome, ending an `ended` run with one
 *                    `endRun`; a terminal run, or one awaiting
 *                    re-authorization while its window is open, is not run
 *   reauthorizeRun — one re-authorization presentation (AD-13): only a run
 *                    awaiting re-authorization is considered; the presentation
 *                    is verified, the lifecycle re-establishes its custody
 *                    (writing nothing), and the run store commits record and
 *                    custody in one fenced write; every decided outcome is
 *                    audited once (an Err, deciding none, is logged), and an
 *                    accepted one wakes the run
 *   recordApproval — one approval attempt (FR-028): a channel's request is
 *                    authorized here, against the one run view it loads; an
 *                    authorized attempt's decision is ONE value written whole,
 *                    approver included, by one conditional create (SET NX
 *                    guarded on the pending marker, in one optimistic
 *                    transaction; the first writer wins); every attempt is
 *                    audited once with its outcome, after the write; an
 *                    accepted or duplicate attempt wakes the run
 *   getRun         — a run's view (status poll): its metadata, the principal
 *                    it acts as and, parked awaiting re-authorization, what to
 *                    present and until when
 *
 * A park (AD-13): a slice that parked for its delegated credential settles
 * `awaiting-reauthorization`, keeping a refusal's claims challenge for the
 * run's view (ADR-0111), and sends its owner team one notice, which names no
 * challenge, while the window (until the run deadline) is open; a park, or a wake, past the window
 * settles the run failed{authority-unavailable{reauthorization-required}},
 * audited `expired` once, and ends it, so the lifecycle releases its custody.
 *
 * INV-4 sibling: the run-authority lifecycle owns custody release. This
 * service calls `establishForRecord`, `reauthorize` and `endRun` and releases
 * nothing itself; INV-7: custody is re-established only through the run
 * store's `markReauthorized`.
 *
 * The acting principal and the re-authorization view are derived in one
 * place, the pure run view core (run-view.ts: `actingPrincipalOf`,
 * `runViewOf`), from the stored authority: the review notification, the
 * re-authorization notice, the status poll, the approve response and the
 * accepted audit record all state those values. A record parked awaiting
 * re-authorization while holding no delegated authority (unbrokered or
 * app-only alike) is an internal invariant breach wherever it is reached, and
 * logged there: its status poll and approval are refused, a presentation for
 * it is refused before any verification, and woken (or parked by a slice) it
 * settles failed as that breach, never audited as an expired window.
 *
 * The service owns the run-store-backed `JobLike` and the `onHumanReview` hook;
 * the `RunExecutorPort` owns the framework call + NodeContext. Everything is
 * injected, so the whole park → notify → approve → resume → complete loop is
 * unit-testable against the real framework kernel with in-memory fakes.
 */

import { match } from "ts-pattern";
import type { RunId, NodeId, FrameworkError } from "@fuguejs/framework";
import { ok, err, EXECUTOR_NODE_ID, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError, RetryAfterSeconds } from "../domain/host-error.js";
import { formatHostError, internalInvariantViolated, retryAfterSeconds, tenantOverQuota } from "../domain/host-error.js";
import type { TenantId } from "../domain/tenant.js";
import type { AgentClientId } from "../domain/auth.js";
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
import { boundAuthorityOf } from "../domain/bound-authority.js";
import { delegatedBoundOf } from "../domain/run-authority.js";
import { epochMsOf } from "../domain/duration.js";
import { discloseFrameworkError } from "../domain/framework-error-http.js";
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
  ApprovalAttempt,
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
} from "./decision.js";
import { approverDisplayOf } from "./approval-display.js";
import type { AttemptResolution } from "./decision.js";
import { logWithoutThrowing } from "./diagnostic-logging.js";

/**
 * What the service needs of the run-authority owner (AD-13, INV-4 sibling),
 * as one seam: the run-continuity wiring narrowed to the HITL operations.
 *
 *   lifecycle              — `startRun` persists a run's record inside one
 *                            `establishForRecord`, `reauthorizeRun`
 *                            re-establishes a parked run's custody with
 *                            `reauthorize` (writing nothing; the run store
 *                            commits it), and `processRun` ends a run it
 *                            folded to `ended` with one `endRun`. The service
 *                            releases nothing itself.
 *   verifyReauthorization  — every refusal, then the Entra user token checked
 *                            as at run start.
 *   delegatedAudience      — the agent's delegated audience (INV-5 sibling):
 *                            what a parked run's view and notice name.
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
  /** The run-authority owner's HITL seam: one collaborator for establishment, re-authorization and ending. */
  readonly runAuthority: HitlRunAuthority;
  /** The establishment window of a durable run: its record's retention (`HITL_RUN_TTL_SEC`). */
  readonly runTtl: DurationMs;
  /**
   * The worker's resolved tenant (ADR-0074). Names the `tenant-over-quota` error
   * the `maxQueuedRuns` gate returns — its OWN tenant, so no cross-tenant leak.
   */
  readonly tenant: TenantId;
  /**
   * Per-tenant ceiling on outstanding (non-terminal) HITL runs (ADR-0074,
   * `admission.maxQueuedRuns`). `startRun` refuses with `tenant-over-quota` (429)
   * when the active-run count is already at this limit. UNSET → unlimited
   * (backwards compatible: the single-tenant path and pre-field workers don't gate).
   */
  readonly maxQueuedRuns?: number;
  /**
   * Retry-After (seconds) advertised on the `tenant-over-quota` refusal.
   * Default `DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS` (5), applied at construction.
   */
  readonly retryAfterSeconds?: number;
  readonly logger?: LogPort;
  /**
   * The identity audit channel the hitl-decision records go to (FR-028).
   * Defaults to `logger`: host.ts's audit channel is its log channel.
   */
  readonly audit?: LogPort;
}

declare const __maxQueuedRunsBrand: unique symbol;
/** A queue-depth ceiling: a non-negative safe integer (`0` refuses every durable start). */
export type MaxQueuedRuns = number & {
  readonly [__maxQueuedRunsBrand]: "MaxQueuedRuns";
};

/**
 * Smart constructor for a queue-depth ceiling, the sibling of `retryAfterSeconds`:
 * a negative, fractional or non-finite ceiling throws `RangeError`.
 */
export const maxQueuedRuns = (value: number): MaxQueuedRuns => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("maxQueuedRuns must be a non-negative safe integer");
  }
  return value as MaxQueuedRuns;
};

/**
 * The queue-depth admission policy (ADR-0074), resolved ONCE at construction
 * from `maxQueuedRuns` / `retryAfterSeconds`. `unlimited` (no ceiling
 * configured) never reads the active-run count; `bounded` carries everything
 * the refusal needs, its ceiling and Retry-After already parsed.
 */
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

/**
 * Resolve the admission policy from the service deps. Parses the ceiling and
 * the Retry-After here, so a malformed one (negative, fractional) throws
 * `RangeError` at composition instead of at the first start or refusal.
 */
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

/**
 * The bounded gate's decision (pure): admit while the tenant's outstanding
 * (non-terminal) run count is below its ceiling, otherwise refuse with the
 * tenant's OWN `tenant-over-quota`.
 */
export const decideQueuedRunAdmission = (
  policy: Extract<QueuedRunAdmission, { readonly kind: "bounded" }>,
  activeRuns: number,
): Result<void, HostError> =>
  activeRuns >= policy.maxQueuedRuns
    ? err(tenantOverQuota(policy.tenant, policy.retryAfterSeconds))
    : ok(undefined);

/**
 * The service's resolved context: the injected collaborators with every
 * construction-time default applied (no optional field left for a use site to
 * default). Each step below takes only the slice of it that it uses.
 */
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
  /** Diagnostics only; `logWithoutThrowing` treats an absent logger as silent. */
  readonly logger: LogPort | undefined;
  /** Where every approval attempt's hitl-decision record, and every delegation-reauthorization record, goes. */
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
 * What one approval attempt came to (FR-028), as its channel is answered,
 * with the run as the attempt read it. Every outcome but `run-unknown` names a
 * known run: an accepted or duplicate attempt resolved its gate, a
 * not-pending one found no gate pending, and an unauthorized one was refused
 * against its owning team. An attempt at a run the store does not hold is
 * `run-unknown` whatever approver it named (a refusal needs a team to refuse
 * against); its audit record keeps the outcome the attempt came to.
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
  /**
   * Seed, establish and persist an admitted run, then request its initial
   * wakeup. The record is created under the admitted run id inside one
   * `establishForRecord`, storing the bare established authority; a refused
   * establishment answers `run-authority-refused`.
   */
  startRun(admitted: AdmittedRun, input: unknown): Promise<Result<{ runId: RunId }, HostError>>;
  /** Worker handler: execute/resume `runId` and fold the outcome into its status. */
  processRun(lease: RunLease): Promise<Result<void, HostError>>;
  /**
   * One approval attempt (FR-028): the request is authorized against the
   * run's owning team; an authorized attempt stores its whole decision at its
   * gate when the gate is still pending (first writer wins), a refused one
   * writes nothing; either way the attempt is audited once with its outcome.
   * Accepted and duplicate attempts request a resume wakeup. Only an
   * infrastructure failure, which decides no outcome, is an error: it is
   * logged with the run, channel and approver, since no audit record names it.
   */
  recordApproval(runId: RunId, request: ApprovalRequest): Promise<Result<ApprovalAnswer, HostError>>;
  /**
   * One re-authorization presentation for a parked run (AD-13). Ok: the run is
   * re-authorized (record and custody committed together) and woken. A
   * refused presentation is `run-authority-refused{refusal}`; a run that is
   * unknown, not awaiting re-authorization, or re-authorized by a concurrent
   * presentation first is `run-not-awaiting-reauthorization`. Every decided
   * outcome, accepted or refused, is audited once (delegation-reauthorization).
   * An Err decides no outcome (a store failure, an internal invariant breach
   * such as a parked run holding no delegated authority, or a throw): it is
   * logged, not audited.
   */
  reauthorizeRun(runId: RunId, presentation: ReauthorizationPresentation): Promise<Result<void, HostError>>;
  /**
   * Idempotently wake queued/running/reauthorized runs and suspended runs with
   * a durable decision; a run awaiting re-authorization is woken only once its
   * window has closed, so the wake settles it failed.
   */
  reconcileActiveRuns(): Promise<Result<readonly ReconciliationAttempt[], HostError>>;
  /**
   * A run's view (status poll): its metadata, the principal it acts as and,
   * awaiting re-authorization, its view at the service clock; `ok(null)` if unknown.
   */
  getRun(runId: RunId): Promise<Result<RunView | null, HostError>>;
}

/** Who presents for a parked run, and the delegated header they present (parsed, never verified). */
export type ReauthorizationPresentation = { readonly identity: RunAuthorityIdentity; readonly header: DelegatedHeader };

/** The presenter a context's clock reading yields. */
const presenterAt = (ctx: Pick<HitlRunContext, "delegatedAudience">, nowMs: EpochMs): ReauthorizationPresenter => ({
  audienceOf: ctx.delegatedAudience,
  nowMs,
});

/**
 * A run's view at `nowMs`. A record the view core refuses (parked awaiting
 * re-authorization while holding no delegated authority) is an internal
 * invariant breach: no admission or settle writes one.
 */
const runViewAt = (ctx: Pick<HitlRunContext, "delegatedAudience">, record: RunMetadata, nowMs: EpochMs): Result<RunView, HostError> => {
  const view = runViewOf(record, presenterAt(ctx, nowMs));
  return view.ok ? view : err(awaitingWithoutDelegation(view.error.runId));
};

/** The one breach every site names: a run awaiting re-authorization that holds no delegated authority. */
const AWAITING_WITHOUT_DELEGATION = "a run awaiting re-authorization holds no delegated authority";

/** The invariant breach of a run awaiting re-authorization that holds no delegated authority. */
const awaitingWithoutDelegation = (runId: RunId): HostError =>
  internalInvariantViolated(AWAITING_WITHOUT_DELEGATION, { runId });

/**
 * The failure a parked delegated run settles with once its window has closed:
 * the capability's delegated credential stays unavailable, for the reason it
 * parked, naming the run's agent client. A refusal's claims challenge is not
 * carried onto it (ADR-0111): it is presented only while the window is open,
 * and no client can answer a closed one.
 */
const reauthorizationExpiredFailure = (authority: UserDelegatedAuthority, status: AwaitingReauthorizationStatus): FrameworkError => ({
  kind: "authority-unavailable",
  agentClientId: authority.agentClientId,
  scope: status.capability,
  cause: { kind: "reauthorization-required", reason: status.reason },
});

/** A parked status as the owner team's notice names it: node, capability and reason, never the claims challenge (ADR-0111). */
const noticedStatusOf = ({ kind, nodeId, capability, reason }: AwaitingReauthorizationStatus): NoticedReauthorizationStatus => ({
  kind,
  nodeId,
  capability,
  reason,
});

/**
 * What a run holding no delegated authority (unbrokered or app-only) settles
 * with if found parked: only a delegated credential waits on its initiator's
 * re-authorization, so no admission or settle parks one. The record is corrupt
 * or hand-edited, and settles as that broken invariant, never as an authority
 * failure (naming a blank agent client, or an app-only agent whose credential
 * no initiator can renew).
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

/**
 * How a best-effort port call failed, for its log line: its Err's kind, a
 * throw's safe message, or `undefined` when it succeeded.
 */
const failureOfCall = (call: () => Promise<Result<unknown, { readonly kind: string }>>): Promise<string | undefined> =>
  Promise.resolve()
    .then(call)
    .then(
      (result): string | undefined => (result.ok ? undefined : result.error.kind),
      (thrown: unknown): string => safeErrorMessage(thrown),
    );

/** The clock's reading as the instant a view, a window or a decision is judged at. */
const readEpochMs = (clock: () => number): Result<EpochMs, HostError> => {
  const timestamp = readRunTimestamp(clock);
  return timestamp.ok ? ok(epochMsOf(timestamp.value)) : timestamp;
};

/**
 * Request the low-latency wakeup after durable acceptance. Failure is
 * intentionally non-fatal: lifecycle reconciliation owns eventual delivery.
 */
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
 * QUEUE-DEPTH ADMISSION (ADR-0074, FR-032/SC-011 for the durable path): a HITL
 * run returns 202 and continues durably, so the supervisor's request-scoped
 * `maxConcurrentRuns` slot cannot bound it. Gate the per-tenant count of
 * outstanding (non-terminal) runs here, AFTER the DAG is validated (so an
 * unknown DAG still 404s) and BEFORE the run is created (so a refused run
 * consumes no slot). Refuse with the tenant's OWN `tenant-over-quota` (429 +
 * Retry-After). UNSET limit → unlimited (backwards compatible): the
 * `unlimited` policy never reads the active-run count.
 *
 * SOFT CEILING (by design): this is a non-atomic check-then-create over the
 * active-run SET — the per-tenant Redis ACL denies `eval`/Lua (ADR-0067), so
 * there is no atomic check-and-reserve. Concurrent durable starters can each
 * read `active < maxQueuedRuns` before any creates, transiently overshooting
 * the bound by at most the number of concurrent starters. The overshoot
 * self-heals as runs settle and `countActiveRuns` prunes, and is acceptable:
 * a counter-based hard ceiling
 * (INCR/DECR) would add a counter-vs-SET consistency invariant that drifts
 * on crashes. Non-durable load is bounded separately by the supervisor's
 * request-scoped `maxConcurrentRuns` gate.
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
 * The record of an admitted run: created under the bound run id with the DAG
 * and owner team admission read, storing only the bare established authority
 * (IN-6). Runs inside the lifecycle's `establishForRecord`, so a failed create
 * is an abandoned establishment the lifecycle releases.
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

/** A refused establishment answers as the run's refusal; a failed persist as the store's own error. */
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

  // The run is already durably accepted. Do not destroy it merely because
  // the direct wakeup fails: reconciliation enumerates the active record.
  await requestDirectWakeup(
    ctx,
    runId,
    "hitl: run accepted but initial wakeup failed — reconciliation will retry",
  );

  return ok({ runId });
};

/** Fold a finished run's outcome into its persisted status. */
const settleRunOutcome = (
  runStore: RunStorePort,
  lease: RunLease,
  outcome: RunExecOutcome,
): Promise<Result<void, HostError>> =>
  match(outcome)
    .with({ kind: "completed" }, (o) =>
      runStore.setStatus(lease, { kind: "completed", output: o.output }))
    // The checkpoint was already persisted by the job handle on suspend; record
    // the gate so a status poll / Teams card can render the prompt.
    .with({ kind: "suspended" }, (o) =>
      runStore.setStatus(lease, { kind: "suspended", nodeId: o.nodeId, prompt: o.prompt }))
    // Parked for its initiator's re-authorization (AD-13): the custody stays.
    .with({ kind: "awaiting-reauthorization" }, (o) => runStore.setStatus(lease, o))
    .with({ kind: "failed" }, (o) =>
      runStore.setStatus(lease, { kind: "failed", error: o.error }))
    .exhaustive();

/**
 * What one worker pass left a run as (INV-4 sibling): `continuing`, still the
 * service's to drive (parked at a gate or awaiting its initiator's
 * re-authorization, its custody kept, or a record this pass did not run:
 * already terminal, so released when it became terminal, or awaiting
 * re-authorization while its window is open); or `ended` by this pass,
 * which `processRun` hands to the lifecycle's `endRun` exactly once. A typed
 * infrastructure error is neither: the queue retries the pass.
 */
type ProcessRunOutcome =
  | { readonly kind: "continuing" }
  | { readonly kind: "ended"; readonly ending: HitlRunEnding };

const CONTINUING: ProcessRunOutcome = { kind: "continuing" };
const endedAs = (outcome: HitlRunEnding["outcome"]): ProcessRunOutcome => ({ kind: "ended", ending: { outcome } });

/**
 * A settled slice's fold: completed and failed (a rejected gate,
 * `authority-changed` and an expired park included) end the run; a gate
 * suspension and a park awaiting re-authorization continue it.
 */
const processOutcomeOf = (outcome: RunExecOutcome): ProcessRunOutcome =>
  match(outcome)
    .returnType<ProcessRunOutcome>()
    .with({ kind: "completed" }, () => endedAs("completed"))
    .with({ kind: "failed" }, () => endedAs("failed"))
    .with({ kind: "suspended" }, { kind: "awaiting-reauthorization" }, () => CONTINUING)
    .exhaustive();

/** Run/resume the DAG for an already-marked-running record under the live lease, and fold what it settled as. */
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
    // The approval request states the principal the gated step acts as.
    executesAs: actingPrincipalOf(record),
    delivered,
    logger,
  });
  // ADR-0060: decision consumption is deferred to AFTER the post-gate
  // checkpoint is durable (the kernel calls this once the resuming transition
  // is persisted), so a crash mid-resume re-reads the decision instead of
  // losing the approval. The read (onHumanReview) and the consume (here) are
  // deliberately split across the durability boundary.
  const onDecisionConsumed = makeOnDecisionConsumed({ decisions, runId, logger });

  const result = await executor.run({
    runId,
    dagId: record.dagId,
    input: record.input,
    authority: boundAuthorityOf(record),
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

/** One delegation-reauthorization audit record (AD-13): the run and what the call, or the expiry settle, came to. */
const DELEGATION_REAUTHORIZATION = "delegation-reauthorization";

const auditReauthorization = (ctx: Pick<HitlRunContext, "audit">, runId: RunId, outcome: DelegationReauthorizationOutcome): void =>
  logWithoutThrowing(ctx.audit, "info", DELEGATION_REAUTHORIZATION, { runId, ...outcome });

/**
 * A parked run whose window has closed (FR-027): settled failed with its
 * re-authorization failure, audited `expired` once after that write, and
 * ended, so the lifecycle releases its custody. A parked run holding no
 * delegated authority has no window to close: it is the invariant breach,
 * logged, settled failed as that breach and ended, and not audited (no
 * delegation of it expired).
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

/**
 * Deliver a park's one notice to the owner team, best effort: a failed or
 * throwing delivery is logged and the run stays parked (its view still says
 * what to present).
 */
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

/**
 * A slice parked for its initiator's re-authorization (AD-13), at the clock
 * now: with the window open the run settles awaiting-reauthorization, custody
 * kept, and its owner team gets one notice; with it closed the park expires.
 */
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

/**
 * Persist what a slice settled as and fold it: a park through `settlePark`;
 * otherwise a rejected gate's `ApprovalRecord` first, then the status, then
 * the reject's decision cleared.
 */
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
  if (outcome.kind === "failed") logServerFault(ctx, record, outcome.error);
  if (rejectedAt !== undefined) await clearRejectedDecision(ctx, lease.runId, rejectedAt);
  return ok(processOutcomeOf(outcome));
};

/**
 * A run settled failed as a server fault (#59): its status poll answers the
 * generic message, so its formatted detail is logged here, once, with the run
 * id the poll names. A settled answer (a refusal, a rejected request) is the
 * caller's to read and is not logged.
 */
const logServerFault = (ctx: Pick<ExecuteCtx, "logger">, record: RunMetadata, error: FrameworkError): void => {
  const disclosure = discloseFrameworkError(error);
  if (disclosure.kind === "server-fault") {
    logWithoutThrowing(ctx.logger, "error", "hitl: run failed", {
      runId: record.runId,
      dagId: record.dagId,
      kind: error.kind,
      detail: disclosure.detail,
    });
  }
};

/** The gate a failed slice was rejected at, or undefined for any other outcome. */
const rejectedGateOf = (outcome: RunExecOutcome): NodeId | undefined =>
  outcome.kind === "failed" && outcome.error.kind === "rejected" ? outcome.error.nodeId : undefined;

/**
 * Consume a reject's decision once its run is terminal and its record durable.
 * A failure is logged, never raised: the run already ended, and a decision
 * left for a terminal run resolves nothing.
 */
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

/**
 * What a worker slice does with a run in each LC-2 state: execute it
 * (entering `running` first), ignore the wake, or expire a parked run whose
 * window has closed.
 */
type Slice =
  | { readonly kind: "execute" }
  | { readonly kind: "ignore"; readonly warning: string }
  | { readonly kind: "expire"; readonly status: AwaitingReauthorizationStatus };

const sliceOf = (record: RunMetadata, nowMs: EpochMs): Slice =>
  match(record.status)
    .with({ kind: "queued" }, { kind: "running" }, { kind: "suspended" }, { kind: "reauthorized" }, (): Slice => ({ kind: "execute" }))
    // Terminal runs are never re-processed (a double-enqueue after completion).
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

/** One worker pass over the leased run, folded into a ProcessRunOutcome. */
const processLeasedRun = async (ctx: ExecuteCtx, lease: RunLease): Promise<Result<ProcessRunOutcome, HostError>> => {
  const { runStore, logger } = ctx;
  const runId = lease.runId;
  if (lease.signal.aborted) return err({ kind: "run-lease-lost", runId });
  const fetched = await runStore.get(runId);
  if (!fetched.ok) return fetched;
  const record = fetched.value;
  if (record === null) {
    // A stale enqueue: the record was deleted or expired. Nothing to run, but
    // whatever the evicted run still held is released.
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

  // Fail closed before executing: the running write proves both metadata
  // writability and current lease ownership. Side effects never start after a
  // known persistence/fencing failure.
  const marked = await runStore.setStatus(lease, { kind: "running" });
  if (!marked.ok) return marked;

  // The review hook delivers a decision; the job records it with the
  // checkpoint past its gate (FR-028).
  const delivered = createDeliveredDecisions();
  const jobLikeResult = makeRunStoreJobLike(runStore, lease, record, delivered);
  if (!jobLikeResult.ok) {
    // A corrupt checkpoint will not heal on retry — settle the run `failed`
    // (terminal) so a status poll surfaces it, and end it so the worker does
    // NOT re-process (a retry would only hit the same corrupt state).
    logWithoutThrowing(logger, "error", "hitl: corrupt checkpoint — settling run failed", {
      runId,
      error: jobLikeResult.error.kind,
    });
    const settled = await runStore.setStatus(lease, { kind: "failed", error: asRunFailure(jobLikeResult.error) });
    return settled.ok ? ok(endedAs("corrupt-checkpoint")) : settled;
  }
  return executeRun(ctx, lease, record, jobLikeResult.value, delivered);
};

/** The failure a run whose processing was abandoned settles with. */
const abandonedFailure = (thrown: unknown): FrameworkError => ({
  kind: "node-crash",
  retriability: "non-retriable",
  nodeId: EXECUTOR_NODE_ID,
  message: `host run processing abandoned: ${safeErrorMessage(thrown)}`,
});

/**
 * IN-9: a pass that threw past every port's typed error channel is a contract
 * violation, not a settled outcome. The run is settled `failed` where the lease
 * still allows it (best effort: that write is a port call too) and ended
 * `processing-abandoned`, so the lifecycle releases its custody. The throw is
 * logged, never rethrown: the queue would only replay the same violation.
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

/**
 * The worker handler: one pass, folded into a ProcessRunOutcome, and the one
 * `endRun` an `ended` outcome takes (INV-4: the lifecycle releases, never this
 * service).
 */
const processRun = async (ctx: ProcessCtx, lease: RunLease): Promise<Result<void, HostError>> => {
  const processed = await processLeasedRun(ctx, lease).catch((thrown: unknown) => abandonProcessing(ctx, lease, thrown));
  if (!processed.ok) return processed;
  if (processed.value.kind === "ended") await ctx.runAuthority.endRun(lease.runId, processed.value.ending);
  return ok(undefined);
};

/**
 * The gate an attempt decides: the card's own node, or (an HTTP approval of
 * the run's current gate) the node the run is suspended at. `undefined` when
 * the run is parked at no gate: nothing is pending to write.
 */
const gateNodeOf = (gate: DecisionGate, view: RunView): NodeId | undefined => {
  if (gate.kind === "card") return gate.nodeId;
  const { status } = view.record;
  return status.kind === "suspended" ? status.nodeId : undefined;
};

/**
 * Decide one authorized-or-refused attempt (IN-20): a refused attempt and one
 * with no gate to decide write nothing; otherwise the decision store's one
 * `resolvePending` write, classified. The pending marker is the gate's
 * authority during a run's brief `running` window, so a card naming its gate
 * is written even then.
 */
const decideAttempt = async (
  ctx: Pick<ApprovalCtx, "decisions">,
  runId: RunId,
  attempt: ApprovalAttempt,
  view: RunView | undefined,
  decidedAtMs: EpochMs,
): Promise<Result<AttemptResolution, HostError>> => {
  if (attempt.kind === "unauthorized") return ok({ outcome: "unauthorized", attempt, view });
  if (attempt.kind === "unknown-run" || view === undefined) return ok({ outcome: "not-pending", attempt, view });
  const nodeId = gateNodeOf(attempt.gate, view);
  if (nodeId === undefined) return ok({ outcome: "not-pending", attempt, view });
  const resolved = await ctx.decisions.resolvePending(runId, nodeId, decisionOf(attempt, decidedAtMs));
  if (!resolved.ok) return resolved;
  const outcome = classifyDecisionAttempt(attempt, resolved.value);
  return ok({ outcome, attempt, view, nodeId });
};

/** What the channel is answered: the outcome and the run as the attempt read it, or run-unknown when it read none. */
const answerOf = (resolution: AttemptResolution): ApprovalAnswer =>
  match(resolution)
    .returnType<ApprovalAnswer>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, ({ outcome, view }) => ({ outcome, view }))
    .with({ outcome: "not-pending" }, { outcome: "unauthorized" }, ({ outcome, view }) =>
      view === undefined ? RUN_UNKNOWN : { outcome, view },
    )
    .exhaustive();

/** The run's view as of `nowMs`, or `null` when no record is stored. */
const viewRun = async (ctx: ViewCtx, runId: RunId, nowMs: EpochMs): Promise<Result<RunView | null, HostError>> => {
  const fetched = await ctx.runStore.getMetadata(runId);
  if (!fetched.ok) return fetched;
  return fetched.value === null ? ok(null) : runViewAt(ctx, fetched.value, nowMs);
};

/**
 * A status poll. A failure (a store fault, a clock fault, a record with no
 * view) is logged here with its detail, since the HTTP surface discloses a
 * server fault only generically.
 */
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

/**
 * Resolve one request: stamp it, load the run's one view, authorize the
 * request against the run's owning team, and decide the attempt. Nothing is
 * audited here: an infrastructure failure decides no outcome.
 */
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
  const view = fetched.value ?? undefined;
  const attempt = approvalAttemptOf(request, view?.record.ownerTeam);
  const decided = await decideAttempt(ctx, runId, attempt, view, atMs);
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

  // Both accepted and duplicate identify a durable decision that is safe to
  // wake on. A failed direct wakeup does not revoke the recorded decision.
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

/** Outcome of inspecting one active run: a wakeup to request, or why it is not woken. */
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
    // Parity with processRun: a stale active-run id (record deleted/expired) is
    // skipped, but the skip is surfaced so an id that should not be active is
    // diagnosable from the logs rather than silently swallowed each sweep.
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
    // Settled: nothing to wake.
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

/** What a presentation came to, decided before its audit: every outcome but an expiry settle's. */
type PresentationOutcome = Exclude<DelegationReauthorizationOutcome, { readonly outcome: "expired" }>;

const NOT_AWAITING: PresentationOutcome = { outcome: "refused", refusal: { kind: "run-not-awaiting-reauthorization" } };

/**
 * Decide one presentation (AD-13): only a run read as awaiting
 * re-authorization is considered, before any verification; then the
 * verifier, the lifecycle's re-establishment (nothing written) and the run
 * store's one fenced commit of record and custody, guarded on the bytes read,
 * whose answer presentationOutcomeOf maps. An Err decided no outcome.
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

/**
 * The presentation's outcome from the commit's answer: marked is accepted; a
 * record no longer the one read (a concurrent presentation won, or the record
 * ended or was evicted) is not-awaiting (409); under a second of the window
 * left at the commit is window-closed (410), the run left awaiting.
 */
const presentationOutcomeOf = (mark: ReauthorizationMark): PresentationOutcome =>
  match(mark)
    .with("marked", (): PresentationOutcome => ({ outcome: "accepted" }))
    .with("not-current", () => NOT_AWAITING)
    .with("window-closed", (): PresentationOutcome => ({ outcome: "refused", refusal: { kind: "reauthorization-window-closed" } }))
    .exhaustive();

/** A presentation's answer: Ok when accepted, its refusal otherwise. */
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
  // One delegation-reauthorization record per call, after its write.
  auditReauthorization(ctx, runId, decided.value);
  if (decided.value.outcome === "accepted") {
    await requestDirectWakeup(ctx, runId, "hitl: run re-authorized but its resume wakeup failed — reconciliation will retry");
  }
  return presentationAnswer(runId, decided.value);
};

/**
 * One process's presentations for a run, one at a time: each starts after
 * every earlier one for that run settled, so a double click's second
 * presentation reads the first's commit and is refused before any
 * verification or on-behalf-of exchange. Across processes the fenced commit
 * alone decides the race (the loser's guard fails, nothing written).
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

/** Apply every construction-time default once (pure). */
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
  };
};
