/**
 * One cancellation attempt at a run (`POST /runs/:runId/cancel`, #237):
 * authorized against the run's owning team, written once as `cancelled`,
 * audited once, custody released through the lifecycle owner, and the open
 * review card closed when the run was suspended at a gate.
 *
 * Cancelling an already-cancelled run is idempotent (`duplicate`); a run that
 * ended completed or failed is answered `already-ended` and never rewritten.
 */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { NodeId, Result, RunId } from "@fuguejs/framework";
import type { AuthIdentity } from "../domain/auth.js";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/primitives.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { authorizeApproval } from "./decision.js";
import { httpApproverOf } from "./identity.js";
import type { ActedBy, RunView } from "./types.js";
import type { CancelAnswer } from "./run-service-contract.js";
import { awaitingWithoutDelegation, presenterAt, readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import { viewRun } from "./read-run-view.js";
import type { ViewCtx } from "./read-run-view.js";
import { runViewOf } from "./run-view.js";

type CancelCtx = ViewCtx & Pick<HitlRunContext, "runAuthority" | "notifier" | "audit" | "logger">;

type CancelAuditOutcome = CancelAnswer["outcome"];
type HttpApprover = ReturnType<typeof httpApproverOf>;

/** One `hitl-cancel` audit payload; the trusted bridge's attribution sits beside the verified approver. */
export type CancelAuditRecord = Readonly<{
  runId: RunId;
  atMs: EpochMs;
  channel: "http";
  approver: HttpApprover;
  actedBy?: ActedBy;
  outcome: CancelAuditOutcome;
}>;

const cancelAuditOf = (
  runId: RunId,
  atMs: EpochMs,
  identity: AuthIdentity,
  actedBy: ActedBy | undefined,
  outcome: CancelAuditOutcome,
): CancelAuditRecord => ({
  runId,
  atMs,
  channel: "http",
  approver: httpApproverOf(identity),
  ...(actedBy === undefined ? {} : { actedBy }),
  outcome,
});

/** Best effort, like every card edit: the cancellation is already durable. */
const closeCancelledCard = async (
  { notifier, logger }: Pick<CancelCtx, "notifier" | "logger">,
  gate: { readonly runId: RunId; readonly nodeId: NodeId },
): Promise<void> => {
  try {
    await notifier.showCancelled?.(gate);
  } catch (thrown) {
    logWithoutThrowing(logger, "warn", "hitl: a cancelled review could not be shown where it was delivered", {
      runId: gate.runId,
      nodeId: gate.nodeId,
      error: safeErrorMessage(thrown),
    });
  }
};

const ticketOf = (outcome: "cancelled" | "already-cancelled" | "already-ended", view: RunView): CancelAnswer =>
  outcome === "already-ended"
    ? { outcome: "already-ended", view }
    : { outcome: outcome === "cancelled" ? "accepted" : "duplicate", view };

export const cancelRun = async (
  ctx: CancelCtx,
  runId: RunId,
  identity: AuthIdentity,
  actedBy?: ActedBy,
): Promise<Result<CancelAnswer, HostError>> => {
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;
  const fetched = await viewRun(ctx, runId, now.value);
  if (!fetched.ok) return fetched;
  const before = fetched.value;
  if (before === null) {
    logWithoutThrowing(ctx.audit, "info", "hitl-cancel", cancelAuditOf(runId, now.value, identity, actedBy, "run-unknown"));
    return ok({ outcome: "run-unknown" });
  }
  if (!authorizeApproval(identity, before.record.ownerTeam).ok) {
    logWithoutThrowing(ctx.audit, "info", "hitl-cancel", cancelAuditOf(runId, now.value, identity, actedBy, "unauthorized"));
    return ok({ outcome: "unauthorized", view: before });
  }

  const cancelled = await ctx.runStore.cancel(runId);
  if (!cancelled.ok) {
    // No outcome was decided, so no audit record names this attempt: leave its trace here.
    logWithoutThrowing(ctx.logger, "error", "hitl: cancellation failed before its outcome was decided — not audited", {
      runId,
      error: cancelled.error.kind,
    });
    return cancelled;
  }
  const finalView = runViewOf(cancelled.value.record, presenterAt(ctx, now.value));
  if (!finalView.ok) return err(awaitingWithoutDelegation(finalView.error.runId));
  const answer = ticketOf(cancelled.value.kind, finalView.value);
  logWithoutThrowing(ctx.audit, "info", "hitl-cancel", cancelAuditOf(runId, now.value, identity, actedBy, answer.outcome));

  if (cancelled.value.kind === "cancelled" || cancelled.value.kind === "already-cancelled") {
    await ctx.runAuthority.endRun(runId, { outcome: "cancelled" });
    const suspended = before.record.status.kind === "suspended" ? before.record.status : undefined;
    if (suspended !== undefined) await closeCancelledCard(ctx, { runId, nodeId: suspended.nodeId });
  }
  return ok(answer);
};
