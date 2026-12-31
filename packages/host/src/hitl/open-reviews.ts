/**
 * The reviews that wait for a decision and that the caller may make, for an app
 * that shows them itself (ADR-0142). Each one is named as a decision names it,
 * without its output: `readReview` answers that, and audits who read it.
 */

import { ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import type { AuthIdentity } from "../domain/auth.js";
import { formatHostError } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { authorizeApproval } from "./decision.js";
import type { DecisionStorePort } from "./ports.js";
import { reviewClosesAt, sameSuspension } from "./review-window.js";
import { readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import type { OpenReview } from "./run-service-contract.js";
import type { RunMetadata } from "./types.js";

type OpenReviewsCtx = Pick<HitlRunContext, "clock" | "runTtl" | "logger"> & {
  readonly runStore: Pick<HitlRunContext["runStore"], "listActiveRunIds" | "getMetadata">;
  readonly decisions: Pick<DecisionStorePort, "getDecision" | "getOpening">;
};

/** A review the run waits at, still to be checked for a decision. */
export type AwaitedReview = Omit<OpenReview, "opening">;

/** The review `identity` may decide in `record` at `nowMs`, or `undefined`: no gate, a closed one, or another team's. Pure. */
export const awaitedReviewOf = (
  record: RunMetadata,
  identity: AuthIdentity,
  hostWindow: DurationMs,
  nowMs: EpochMs,
): AwaitedReview | undefined => {
  const { runId, dagId, ownerTeam, status, updatedAtMs } = record;
  if (status.kind !== "suspended" || !authorizeApproval(identity, ownerTeam).ok) return undefined;
  const openUntil = reviewClosesAt({ status, updatedAtMs }, hostWindow);
  return nowMs < openUntil ? { runId, dagId, nodeId: status.nodeId, prompt: status.prompt, openUntil } : undefined;
};

/**
 * `review` once its gate is known to be open and undecided. `record` is read
 * again last: a run sent back into its gate between the reads would otherwise be
 * listed with its new opening beside its old prompt. The next request lists it.
 */
const undecided = async (
  { runStore, decisions }: OpenReviewsCtx,
  record: RunMetadata,
  review: AwaitedReview,
): Promise<Result<OpenReview | undefined, HostError>> => {
  const decision = await decisions.getDecision(review.runId, review.nodeId);
  if (!decision.ok) return decision;
  if (decision.value !== null) return ok(undefined);
  const opening = await decisions.getOpening(review.runId, review.nodeId);
  if (!opening.ok) return opening;
  if (opening.value === null) return ok(undefined);
  const now = await runStore.getMetadata(review.runId);
  if (!now.ok) return now;
  return ok(now.value !== null && sameSuspension(record, now.value) ? { ...review, opening: opening.value } : undefined);
};

const openReviewOf = async (
  ctx: OpenReviewsCtx,
  runId: RunId,
  identity: AuthIdentity,
  nowMs: EpochMs,
): Promise<Result<OpenReview | undefined, HostError>> => {
  const record = await ctx.runStore.getMetadata(runId);
  if (!record.ok) return record;
  if (record.value === null) return ok(undefined);
  const review = awaitedReviewOf(record.value, identity, ctx.runTtl, nowMs);
  return review === undefined ? ok(undefined) : undecided(ctx, record.value, review);
};

const collect = async (ctx: OpenReviewsCtx, identity: AuthIdentity): Promise<Result<readonly OpenReview[], HostError>> => {
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;
  const active = await ctx.runStore.listActiveRunIds();
  if (!active.ok) return active;
  const open: OpenReview[] = [];
  for (const runId of active.value) {
    const review = await openReviewOf(ctx, runId, identity, now.value);
    if (review.ok) {
      if (review.value !== undefined) open.push(review.value);
      continue;
    }
    if (review.error.kind !== "internal-invariant-violated") return review;
    // One damaged record must not hide every other review.
    logWithoutThrowing(ctx.logger, "error", "hitl: a run was left out of the open reviews: what is stored of it cannot be read", {
      runId,
      message: formatHostError(review.error),
    });
  }
  return ok(open.sort((a, b) => a.openUntil - b.openUntil));
};

/** The one that closes first comes first. A failure is logged here with its detail: the HTTP surface discloses it only generically. */
export const listOpenReviews = async (ctx: OpenReviewsCtx, identity: AuthIdentity): Promise<Result<readonly OpenReview[], HostError>> => {
  const listed = await collect(ctx, identity);
  if (!listed.ok) {
    logWithoutThrowing(ctx.logger, "error", "hitl: listing the open reviews failed", { error: listed.error.kind, message: formatHostError(listed.error) });
  }
  return listed;
};
