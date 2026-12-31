/** A run as its caller may see it, at the service clock. */

import { err, ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import { formatHostError } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/primitives.js";
import type { RunMetadata, RunView } from "./types.js";
import { runViewOf } from "./run-view.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { awaitingWithoutDelegation, presenterAt, readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";

export type ViewCtx = Pick<HitlRunContext, "runStore" | "clock" | "delegatedAudience" | "runTtl">;
type PollCtx = ViewCtx & Pick<HitlRunContext, "logger">;

/** A record the view core refuses is an internal invariant breach: no admission or settle writes one. */
const runViewAt = (ctx: Pick<HitlRunContext, "delegatedAudience" | "runTtl">, record: RunMetadata, nowMs: EpochMs): Result<RunView, HostError> => {
  const view = runViewOf(record, presenterAt(ctx, nowMs));
  return view.ok ? view : err(awaitingWithoutDelegation(view.error.runId));
};

export const viewRun = async (ctx: ViewCtx, runId: RunId, nowMs: EpochMs): Promise<Result<RunView | null, HostError>> => {
  const fetched = await ctx.runStore.getMetadata(runId);
  if (!fetched.ok) return fetched;
  return fetched.value === null ? ok(null) : runViewAt(ctx, fetched.value, nowMs);
};

/** A failure is logged here with its detail: the HTTP surface discloses a server fault only generically. */
export const getRun = async (ctx: PollCtx, runId: RunId): Promise<Result<RunView | null, HostError>> => {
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
