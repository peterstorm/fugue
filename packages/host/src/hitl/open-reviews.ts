/**
 * The reviews that wait for a decision and that the caller may make, for an app
 * that shows them itself (ADR-0142). Each one is named as a decision names it,
 * without its output: `readReview` answers that, and audits who read it.
 */

import { err, ok } from "@fuguejs/framework";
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

/** A run read and the review it may still wait at. */
type Candidate = { readonly record: RunMetadata; readonly review: AwaitedReview };

/** A candidate whose gate has an opening and no decision yet. */
type OpenedCandidate = { readonly candidate: Candidate; readonly opening: OpenReview["opening"] };

/** A damaged record is left out and logged; any other failure stops the whole listing. */
const stopOrLeftOut = (ctx: OpenReviewsCtx, runId: RunId, error: HostError): Result<never, HostError> | undefined => {
  if (error.kind !== "internal-invariant-violated") return err(error);
  // One damaged record must not hide every other review.
  logWithoutThrowing(ctx.logger, "error", "hitl: a run was left out of the open reviews: what is stored of it cannot be read", {
    runId,
    message: formatHostError(error),
  });
  return undefined;
};

/** Stage 1: every active run's record, read at once. */
const candidatesOf = async (
  ctx: OpenReviewsCtx,
  runIds: readonly RunId[],
  identity: AuthIdentity,
  nowMs: EpochMs,
): Promise<Result<readonly Candidate[], HostError>> => {
  const records = await Promise.all(runIds.map(async (runId) => ({ runId, result: await ctx.runStore.getMetadata(runId) })));
  const candidates: Candidate[] = [];
  for (const { runId, result } of records) {
    if (!result.ok) {
      const stop = stopOrLeftOut(ctx, runId, result.error);
      if (stop !== undefined) return stop;
      continue;
    }
    const record = result.value;
    if (record === null) continue;
    const review = awaitedReviewOf(record, identity, ctx.runTtl, nowMs);
    if (review !== undefined) candidates.push({ record, review });
  }
  return ok(candidates);
};

/** Stage 2: every candidate's decision, read at once. */
const undecidedOf = async (ctx: OpenReviewsCtx, candidates: readonly Candidate[]): Promise<Result<readonly Candidate[], HostError>> => {
  const decisions = await Promise.all(candidates.map(async (candidate) => ({
    candidate,
    result: await ctx.decisions.getDecision(candidate.review.runId, candidate.review.nodeId),
  })));
  const undecided: Candidate[] = [];
  for (const { candidate, result } of decisions) {
    if (!result.ok) {
      const stop = stopOrLeftOut(ctx, candidate.review.runId, result.error);
      if (stop !== undefined) return stop;
      continue;
    }
    if (result.value === null) undecided.push(candidate);
  }
  return ok(undecided);
};

/** Stage 3: every undecided candidate's opening, read at once. */
const openedOf = async (ctx: OpenReviewsCtx, undecided: readonly Candidate[]): Promise<Result<readonly OpenedCandidate[], HostError>> => {
  const openings = await Promise.all(undecided.map(async (candidate) => ({
    candidate,
    result: await ctx.decisions.getOpening(candidate.review.runId, candidate.review.nodeId),
  })));
  const opened: OpenedCandidate[] = [];
  for (const { candidate, result } of openings) {
    if (!result.ok) {
      const stop = stopOrLeftOut(ctx, candidate.review.runId, result.error);
      if (stop !== undefined) return stop;
      continue;
    }
    if (result.value !== null) opened.push({ candidate, opening: result.value });
  }
  return ok(opened);
};

/** Stage 4: read the record again, so a re-park under a new opening is not listed beside its old prompt. */
const stillOpenOf = async (ctx: OpenReviewsCtx, opened: readonly OpenedCandidate[]): Promise<Result<readonly OpenReview[], HostError>> => {
  const latest = await Promise.all(opened.map(async ({ candidate, opening }) => ({
    candidate,
    opening,
    result: await ctx.runStore.getMetadata(candidate.review.runId),
  })));
  const open: OpenReview[] = [];
  for (const { candidate, opening, result } of latest) {
    if (!result.ok) {
      const stop = stopOrLeftOut(ctx, candidate.review.runId, result.error);
      if (stop !== undefined) return stop;
      continue;
    }
    if (result.value !== null && sameSuspension(candidate.record, result.value)) {
      open.push({ ...candidate.review, opening });
    }
  }
  return ok(open);
};

/**
 * Each stage reads every candidate at once, so a Redis client pipelines the
 * per-run GETs instead of waiting for one run before the next.
 */
const collect = async (ctx: OpenReviewsCtx, identity: AuthIdentity): Promise<Result<readonly OpenReview[], HostError>> => {
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;
  const active = await ctx.runStore.listActiveRunIds();
  if (!active.ok) return active;

  const candidates = await candidatesOf(ctx, active.value, identity, now.value);
  if (!candidates.ok) return candidates;
  const undecided = await undecidedOf(ctx, candidates.value);
  if (!undecided.ok) return undecided;
  const opened = await openedOf(ctx, undecided.value);
  if (!opened.ok) return opened;
  const open = await stillOpenOf(ctx, opened.value);
  return open.ok ? ok([...open.value].sort((a, b) => a.openUntil - b.openUntil)) : open;
};

/** The one that closes first comes first. A failure is logged here with its detail: the HTTP surface discloses it only generically. */
export const listOpenReviews = async (ctx: OpenReviewsCtx, identity: AuthIdentity): Promise<Result<readonly OpenReview[], HostError>> => {
  const listed = await collect(ctx, identity);
  if (!listed.ok) {
    logWithoutThrowing(ctx.logger, "error", "hitl: listing the open reviews failed", { error: listed.error.kind, message: formatHostError(listed.error) });
  }
  return listed;
};
