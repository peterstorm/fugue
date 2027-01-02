/** What the run service's operations share: their collaborators, a typed read of the clock, the failure of a best-effort call, the direct wakeup and the re-authorization audit. */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { DagId, Result, RunId } from "@fuguejs/framework";
import { formatHostError, internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type {
  DelegationReauthorizationOutcome,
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
import type { RunPresenter } from "./run-view.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { QueuedRunAdmission } from "./queued-run-admission.js";
import type { HitlRunAuthority } from "./run-service-contract.js";
import type { ConcurrencyState } from "../domain/concurrency.js";
import type { CircuitConfig, CircuitPort } from "../domain/circuit-guard.js";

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
  readonly audit: LogPort;
  /** Shared host execution limits; absent in unit tests that do not exercise admission. */
  readonly concurrency: { readonly get: () => ConcurrencyState; readonly set: (state: ConcurrencyState) => void } | undefined;
  readonly circuit: CircuitPort | undefined;
  readonly circuitConfigOf: ((dagId: DagId) => CircuitConfig) | undefined;
  /** Base requeue delay when capacity or a breaker defers a slice; default 1000ms. */
  readonly deferDelayMs: number | undefined;
}

type WakeupCtx = Pick<HitlRunContext, "runQueue" | "logger">;

export const presenterAt = (ctx: Pick<HitlRunContext, "delegatedAudience" | "runTtl">, nowMs: EpochMs): RunPresenter => ({
  audienceOf: ctx.delegatedAudience,
  nowMs,
  hostWindow: ctx.runTtl,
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
      : err(internalInvariantViolated(`HITL clock returned an invalid timestamp: ${timestamp.error}`, {}));
  } catch (error) {
    const detail = safeErrorMessage(error);
    return err(internalInvariantViolated(`HITL clock threw outside its port contract: ${detail}`, { error: detail }));
  }
};

export const readEpochMs = (clock: () => number): Result<EpochMs, HostError> => {
  const timestamp = readRunTimestamp(clock);
  return timestamp.ok ? ok(epochMsOf(timestamp.value)) : timestamp;
};

/** How a best-effort port call failed (its Err as `describe` says it, by default its kind, or a throw's safe message), or `undefined` when it succeeded. */
export const failureOfCall = <E extends { readonly kind: string }>(
  call: () => Promise<Result<unknown, E>>,
  describe: (error: E) => string = ({ kind }) => kind,
): Promise<string | undefined> =>
  Promise.resolve()
    .then(call)
    .then(
      (result): string | undefined => (result.ok ? undefined : describe(result.error)),
      (thrown: unknown): string => safeErrorMessage(thrown),
    );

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
