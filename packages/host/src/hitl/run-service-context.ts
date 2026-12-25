/** What the run service's operations share: their collaborators, a typed read of the clock, the direct wakeup and the re-authorization audit. */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import { formatHostError, internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { AgentClientId } from "../domain/auth.js";
import type {
  DelegatedAudienceAnswer,
  DelegationReauthorizationOutcome,
  RunAuthorityLifecycle,
  VerifyReauthorizationFn,
} from "../domain/delegated-custody-contract.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import { epochMsOf } from "../domain/duration.js";
import type { LogPort } from "../ports.js";
import type {
  DecisionStorePort,
  HumanReviewNotifierPort,
  RunExecutorPort,
  RunQueuePort,
  RunStorePort,
} from "./ports.js";
import { tryRunTimestampMs } from "./types.js";
import type { RunTimestampMs } from "./types.js";
import type { ReauthorizationPresenter } from "./run-view.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { QueuedRunAdmission } from "./queued-run-admission.js";

/**
 * What the service needs of the run-authority owner (AD-13, INV-4 sibling).
 * `delegatedAudience` (INV-5 sibling) is what a parked run's view and notice name.
 */
export type HitlRunAuthority = {
  readonly lifecycle: Pick<RunAuthorityLifecycle, "establishForRecord" | "endRun" | "reauthorize">;
  readonly verifyReauthorization: VerifyReauthorizationFn;
  readonly delegatedAudience: (agent: AgentClientId) => DelegatedAudienceAnswer;
};

/** The injected collaborators with every construction-time default applied; each step picks the slice it uses. */
export interface HitlRunContext {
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

export const presenterAt = (ctx: Pick<HitlRunContext, "delegatedAudience">, nowMs: EpochMs): ReauthorizationPresenter => ({
  audienceOf: ctx.delegatedAudience,
  nowMs,
});

export const AWAITING_WITHOUT_DELEGATION = "a run awaiting re-authorization holds no delegated authority";

export const awaitingWithoutDelegation = (runId: RunId): HostError =>
  internalInvariantViolated(AWAITING_WITHOUT_DELEGATION, { runId });

/** Clock adapters are untrusted I/O seams; keep both throws and bad values typed. */
export const readRunTimestamp = (clock: () => number): Result<RunTimestampMs, HostError> => {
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

export const readEpochMs = (clock: () => number): Result<EpochMs, HostError> => {
  const timestamp = readRunTimestamp(clock);
  return timestamp.ok ? ok(epochMsOf(timestamp.value)) : timestamp;
};

/** The low-latency wakeup after durable acceptance; failure is non-fatal, reconciliation owns eventual delivery. */
export const requestDirectWakeup = async (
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

const DELEGATION_REAUTHORIZATION = "delegation-reauthorization";

export const auditReauthorization = (ctx: Pick<HitlRunContext, "audit">, runId: RunId, outcome: DelegationReauthorizationOutcome): void =>
  logWithoutThrowing(ctx.audit, "info", DELEGATION_REAUTHORIZATION, { runId, ...outcome });
