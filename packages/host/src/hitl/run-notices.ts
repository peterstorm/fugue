/**
 * The notices a run's owner team gets beside its review requests: a run parked
 * for re-authorization (AD-13), and a run that failed once it had reached a review
 * (ADR-0131), whose card is closed too if nobody decided it (ADR-0137). Best effort: a delivery never changes what a run settled as.
 */

import { ok } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import { isGatePhase } from "@fuguejs/framework/advanced";
import type {
  AwaitingReauthorizationStatus,
  NoticedReauthorizationStatus,
  ReauthorizationView,
} from "../domain/delegated-custody-contract.js";
import { failedRunAnswerOf } from "../domain/framework-error-http.js";
import { formatHostError } from "../domain/host-error.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { failureOfCall } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import { parseStoredCheckpoint } from "./stored-checkpoint.js";
import type { ReauthorizationNotice, RunFailedNotice, RunMetadata, RunRecord } from "./types.js";

type NoticeCtx = Pick<HitlRunContext, "notifier" | "logger">;

const sendNotice = async (ctx: NoticeCtx, notice: ReauthorizationNotice | RunFailedNotice, undelivered: string): Promise<void> => {
  const { runId, dagId, ownerTeam } = notice;
  // The whole cause, such as the HTTP status Teams answered: nothing sends this notice again.
  const failure = await failureOfCall(() => ctx.notifier.notify(notice), formatHostError);
  if (failure !== undefined) logWithoutThrowing(ctx.logger, "error", undelivered, { runId, dagId, ownerTeam, error: failure });
};

/** The notice never names the claims challenge (ADR-0111). */
const noticedStatusOf = ({ kind, nodeId, capability, reason }: AwaitingReauthorizationStatus): NoticedReauthorizationStatus => ({
  kind,
  nodeId,
  capability,
  reason,
});

/** An undelivered notice leaves the run parked: its view still says what to present. */
export const notifyReauthorization = (
  ctx: NoticeCtx,
  record: RunMetadata,
  status: AwaitingReauthorizationStatus,
  view: Extract<ReauthorizationView, { readonly window: "open" }>,
): Promise<void> =>
  sendNotice(
    ctx,
    {
      kind: "reauthorization-required",
      runId: record.runId,
      dagId: record.dagId,
      ownerTeam: record.ownerTeam,
      status: noticedStatusOf(status),
      view,
    },
    "hitl: re-authorization notice delivery failed — the run stays parked",
  );

/**
 * Whether a reviewer may have seen the run: it is past a gate, or stopped at
 * one. A resume refused before it read the decision (a changed DAG) stops at
 * its gate, though it was approved; so does a run whose card never got
 * through. An unreadable checkpoint cannot say. Both count: a needless notice
 * costs less than an approver who hears nothing.
 */
const reachedReview = ({ runId, approvals, checkpoint }: Pick<RunRecord, "runId" | "approvals" | "checkpoint">): boolean => {
  if (approvals.length > 0) return true;
  const stored = parseStoredCheckpoint(runId, checkpoint);
  return !stored.ok || isGatePhase(stored.value.state);
};

/** A rejected run gives no notice: the reviewer who ended it knows. Pure. */
export const runFailedNoticeOf = (record: RunRecord): RunFailedNotice | undefined => {
  const { runId, dagId, ownerTeam, status } = record;
  if (status.kind !== "failed" || !reachedReview(record)) return undefined;
  const { kind } = status.error;
  if (kind === "rejected") return undefined;
  return { kind: "run-failed", runId, dagId, ownerTeam, error: { kind, message: failedRunAnswerOf(status.error).message } };
};

/** Close the card of a review nobody decided. */
const showExpiredReview = async ({ notifier, logger }: NoticeCtx, { runId, status }: RunMetadata): Promise<void> => {
  if (status.kind !== "failed" || status.error.kind !== "review-expired") return;
  const { nodeId } = status.error;
  const unshown = await failureOfCall(async () => ok(await notifier.showExpired?.({ runId, nodeId })));
  if (unshown !== undefined) {
    logWithoutThrowing(logger, "warn", "hitl: a closed review could not be shown where it was delivered", { runId, nodeId, error: unshown });
  }
};

/**
 * Tell the owner team that a run its reviewers saw has failed. Read from the
 * record the run settled as, so every way to fail gets the same notice. Sent
 * once: it is lost when the host stops between the settled status and this, or
 * when that write landed but its reply did not, since the retried pass finds a
 * terminal run and leaves it alone.
 */
export const notifyFailedRun = async (ctx: NoticeCtx & Pick<HitlRunContext, "runStore">, runId: RunId): Promise<void> => {
  const failure = await failureOfCall(async () => {
    const settled = await ctx.runStore.get(runId);
    if (settled.ok && settled.value !== null) {
      const notice = runFailedNoticeOf(settled.value);
      if (notice !== undefined) await sendNotice(ctx, notice, "hitl: failed-run notice delivery failed");
      // After the notice, which a slow card edit must not hold up: it is sent once.
      await showExpiredReview(ctx, settled.value);
    }
    return settled;
  });
  if (failure !== undefined) {
    logWithoutThrowing(ctx.logger, "error", "hitl: ended run could not be read — its owner team is not told if it failed", { runId, error: failure });
  }
};
