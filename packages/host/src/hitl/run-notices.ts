/**
 * The notices a run's owner team gets beside its review requests: a run parked
 * for re-authorization (AD-13), and a run that failed after it went to review
 * (ADR-0131). Best effort: a delivery never changes what a run settled as.
 */

import type { DagPhase, RunId } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type {
  AwaitingReauthorizationStatus,
  NoticedReauthorizationStatus,
  ReauthorizationView,
} from "../domain/delegated-custody-contract.js";
import { failedRunAnswerOf } from "../domain/framework-error-http.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { failureOfCall } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import { parseStoredCheckpoint } from "./stored-checkpoint.js";
import type { ReauthorizationNotice, RunFailedNotice, RunMetadata, RunRecord } from "./types.js";

type NoticeCtx = Pick<HitlRunContext, "notifier" | "logger">;

const sendNotice = async (ctx: NoticeCtx, notice: ReauthorizationNotice | RunFailedNotice, undelivered: string): Promise<void> => {
  const failure = await failureOfCall(() => ctx.notifier.notify(notice));
  if (failure !== undefined) logWithoutThrowing(ctx.logger, "error", undelivered, { runId: notice.runId, error: failure });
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

/** Every phase that stands at a gate, whether or not its decision is in. */
const standsAtGate = ({ kind }: DagPhase): boolean =>
  match(kind)
    .with("awaiting-human", "suspended", "retrying-hook", () => true)
    .with("pending", "running", "retrying", "parked", "succeeded", "failed", () => false)
    .exhaustive();

/**
 * Whether a reviewer may have seen the run: it is past a gate, or stopped at
 * one. A resume refused before it read the decision (a changed DAG) stops at
 * its gate, though it was approved. An unreadable checkpoint cannot say, and
 * counts: a needless notice costs less than an approver who hears nothing.
 */
const wentToReview = ({ runId, approvals, checkpoint }: Pick<RunRecord, "runId" | "approvals" | "checkpoint">): boolean => {
  if (approvals.length > 0) return true;
  const stored = parseStoredCheckpoint(runId, checkpoint);
  return !stored.ok || standsAtGate(stored.value.state);
};

/** A rejected run gives no notice: the reviewer who ended it knows. Pure. */
export const runFailedNoticeOf = (record: RunRecord): RunFailedNotice | undefined => {
  const { runId, dagId, ownerTeam, status } = record;
  if (status.kind !== "failed" || status.error.kind === "rejected" || !wentToReview(record)) return undefined;
  const { kind, message } = failedRunAnswerOf(status.error);
  return { kind: "run-failed", runId, dagId, ownerTeam, error: { kind, message } };
};

/**
 * Tell the owner team that a run its reviewers saw has failed. Read from the
 * record the run settled as, so every way to fail gets the same notice. Sent
 * once: a host that stops between the settled status and this loses it.
 */
export const notifyFailedRun = async (ctx: NoticeCtx & Pick<HitlRunContext, "runStore">, runId: RunId): Promise<void> => {
  const failure = await failureOfCall(async () => {
    const settled = await ctx.runStore.get(runId);
    if (!settled.ok) return settled;
    const notice = settled.value === null ? undefined : runFailedNoticeOf(settled.value);
    if (notice !== undefined) await sendNotice(ctx, notice, "hitl: failed-run notice delivery failed");
    return settled;
  });
  if (failure !== undefined) {
    logWithoutThrowing(ctx.logger, "error", "hitl: ended run could not be read — its owner team is not told if it failed", { runId, error: failure });
  }
};
