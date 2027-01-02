/**
 * HITL run service (ADR-0060) — the durable-requeue engine, provider-agnostic.
 * This module is its interface and its construction; each operation is its own
 * module: start-run, process-run, approve-run, cancel-run, reauthorize-run,
 * reconcile-runs, read-run-view, open-reviews and review.
 *
 * INV-4 sibling: the run-authority lifecycle owns custody release; the service
 * releases nothing itself. INV-7: custody is re-established only through the
 * run store's `markReauthorized`.
 */

import type { DagId, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { TenantId } from "../domain/tenant.js";
import type { AuthIdentity } from "../domain/auth.js";
import type { AdmittedRun } from "../domain/run-authority-contract.js";
import type { DurationMs } from "../domain/primitives.js";
import type { LogPort } from "../ports.js";
import type { ConcurrencyState } from "../domain/concurrency.js";
import type { CircuitConfig, CircuitPort } from "../domain/circuit-guard.js";
import type {
  DecisionStorePort,
  HumanReviewNotifierPort,
  RunExecutorPort,
  RunLease,
  RunQueuePort,
  RunStorePort,
} from "./ports.js";
import type { ActedBy, ApprovalRequest, RunView } from "./types.js";
import { readReview } from "./review.js";
import { listOpenReviews } from "./open-reviews.js";
import type {
  OpenReview,
  ReviewAnswer,
  ApprovalAnswer,
  CancelAnswer,
  ReauthorizationPresentation,
  ReconciliationAttempt,
  HitlRunAuthority,
} from "./run-service-contract.js";
import { recordApproval } from "./approve-run.js";
import { cancelRun } from "./cancel-run.js";
import { processRun } from "./process-run.js";
import { queuedRunAdmission } from "./queued-run-admission.js";
import { createPerRunSequencer, reauthorizeRun } from "./reauthorize-run.js";
import { reconcileActiveRuns } from "./reconcile-runs.js";
import { readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import { startRun } from "./start-run.js";
import { getRun, viewRun } from "./read-run-view.js";

interface HitlRunServiceDeps {
  readonly runStore: RunStorePort;
  readonly runQueue: RunQueuePort;
  readonly decisions: DecisionStorePort;
  readonly notifier: HumanReviewNotifierPort;
  readonly executor: RunExecutorPort;
  readonly clock: () => number;
  readonly runAuthority: HitlRunAuthority;
  /** `HITL_RUN_TTL_SEC`: the establishment window of a durable run, and how long each of its reviews stays open (ADR-0137). */
  readonly runTtl: DurationMs;
  /** The worker's own tenant (ADR-0074), named by its `tenant-over-quota` refusal: no cross-tenant leak. */
  readonly tenant: TenantId;
  /** Per-tenant ceiling on outstanding (non-terminal) HITL runs (ADR-0074); unset is unlimited. */
  readonly maxQueuedRuns?: number;
  /** Retry-After (seconds) on the `tenant-over-quota` refusal; default `DEFAULT_QUEUED_RUN_RETRY_AFTER_SECONDS`. */
  readonly retryAfterSeconds?: number;
  readonly logger?: LogPort;
  /** The audit channel (FR-028). Required: falling back to `logger` would leave a refused write uncounted (ADR-0129). */
  readonly audit: LogPort;
  /** Host execution limits and breaker state shared with the synchronous route. */
  readonly concurrency?: { readonly get: () => ConcurrencyState; readonly set: (state: ConcurrencyState) => void };
  readonly circuit?: CircuitPort;
  readonly circuitConfigOf?: (dagId: DagId) => CircuitConfig;
  readonly deferDelayMs?: number;
}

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
   * One cancellation attempt (#237), authorized against the run's owning team.
   * A non-terminal run becomes `cancelled` once; repeating it is `duplicate`,
   * and a run already completed or failed is `already-ended`.
   */
  cancelRun(runId: RunId, identity: AuthIdentity, actedBy?: ActedBy): Promise<Result<CancelAnswer, HostError>>;
  /**
   * One re-authorization presentation for a parked run (AD-13). A run that is
   * unknown, not awaiting, or re-authorized by a concurrent presentation first
   * is `run-not-awaiting-reauthorization`. Every decided outcome is audited
   * once; an Err decides no outcome and is logged, not audited.
   */
  reauthorizeRun(runId: RunId, presentation: ReauthorizationPresentation): Promise<Result<void, HostError>>;
  /**
   * Idempotently wake queued/running/reauthorized runs and suspended runs with
   * a durable decision or a closed window (ADR-0137); a run awaiting re-authorization is woken only once its
   * window has closed, so the wake settles it failed.
   */
  reconcileActiveRuns(): Promise<Result<readonly ReconciliationAttempt[], HostError>>;
  /** A run's view (status poll) at the service clock; `ok(null)` if unknown. */
  getRun(runId: RunId): Promise<Result<RunView | null, HostError>>;
  /** The reviews that wait for a decision `identity` may make, for an app that shows them itself (ADR-0142). Not audited: no output is in it. */
  listOpenReviews(identity: AuthIdentity): Promise<Result<readonly OpenReview[], HostError>>;
  /**
   * What a suspended run has under review, whole (ADR-0123), for a caller who
   * may decide it. Each output shown and each unauthorized caller is audited once.
   */
  readReview(runId: RunId, identity: AuthIdentity): Promise<Result<ReviewAnswer, HostError>>;
}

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
  audit: deps.audit,
  concurrency: deps.concurrency,
  circuit: deps.circuit,
  circuitConfigOf: deps.circuitConfigOf,
  deferDelayMs: deps.deferDelayMs,
});

export const createHitlRunService = (deps: HitlRunServiceDeps): HitlRunService => {
  const ctx = resolveContext(deps);
  const sequenced = createPerRunSequencer();
  return {
    startRun: (admitted, input) => startRun(ctx, admitted, input),
    processRun: (lease) => processRun(ctx, lease),
    recordApproval: (runId, request) => recordApproval(ctx, runId, request),
    cancelRun: (runId, identity, actedBy) => cancelRun(ctx, runId, identity, actedBy),
    reauthorizeRun: (runId, presentation) => sequenced(runId, () => reauthorizeRun(ctx, runId, presentation)),
    reconcileActiveRuns: () => reconcileActiveRuns(ctx),
    getRun: (runId) => getRun(ctx, runId),
    listOpenReviews: (identity) => listOpenReviews(ctx, identity),
    readReview: (runId, identity) =>
      readReview({ ...ctx, viewRun: (id, nowMs) => viewRun(ctx, id, nowMs) }, runId, identity, readEpochMs(ctx.clock)),
  };
};
