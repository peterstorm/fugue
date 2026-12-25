/** One approval attempt at a run (FR-028): authorized, decided, audited once, then the run is woken. */

import { match } from "ts-pattern";
import { ok } from "@fuguejs/framework";
import type { NodeId, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/primitives.js";
import type {
  ApprovalRequest,
  DecideAttempt,
  DecisionAttemptOutcome,
  DecisionGate,
  RunView,
  UnauthorizedAttempt,
  UnknownRunAttempt,
} from "./types.js";
import {
  approvalAttemptOf,
  approvalAuditOf,
  classifyDecisionAttempt,
  decisionOf,
  requestApproverOf,
  unknownRunAttemptOf,
} from "./decision.js";
import type { AttemptResolution } from "./decision.js";
import { approverDisplayOf } from "./approval-display.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { readEpochMs, requestDirectWakeup } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import { viewRun } from "./view-run.js";
import type { ViewCtx } from "./view-run.js";

type ApprovalCtx = ViewCtx & Pick<HitlRunContext, "decisions" | "runQueue" | "audit" | "logger">;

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

/** The gate named, or the node the run is suspended at; `undefined` when parked at no gate. */
const gateNodeOf = (gate: DecisionGate, view: RunView): NodeId | undefined => {
  if (gate.kind === "named") return gate.nodeId;
  const { status } = view.record;
  return status.kind === "suspended" ? status.nodeId : undefined;
};

/**
 * Decide one attempt at a known run (IN-20). The pending marker is the gate's
 * authority during a run's brief `running` window, so an attempt
 * naming its gate is written even then.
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

export const recordApproval = async (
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
