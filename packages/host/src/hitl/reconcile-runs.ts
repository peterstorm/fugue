/**
 * Wake every active run that has something to do and lost its wakeup.
 *
 * A run a worker holds has not lost it. A wakeup for one only fails to get the
 * lease and puts itself back every second until it is free, so a sweep that sent
 * them would add one more such wakeup each time (ADR-0134).
 */

import { ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import { formatHostError } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import { runHasWork } from "./run-work.js";
import type { RunWorkClock } from "./run-work.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import type { ReconciliationAttempt } from "./run-service-contract.js";

type ReconcileCtx = Pick<HitlRunContext, "runStore" | "decisions" | "runQueue" | "clock" | "runTtl" | "logger">;
type InspectCtx = Pick<HitlRunContext, "runStore" | "decisions" | "runQueue" | "logger">;

type ActiveRunInspection =
  | { readonly kind: "wake" }
  | { readonly kind: "skip" }
  | { readonly kind: "inspection-failed"; readonly error: HostError };

const inspectActiveRun = async (
  ctx: InspectCtx,
  runId: RunId,
  clock: RunWorkClock,
): Promise<ActiveRunInspection> => {
  const held = await ctx.runQueue.isHeld(runId);
  if (!held.ok) return { kind: "inspection-failed", error: held.error };
  if (held.value) return { kind: "skip" };
  const run = await ctx.runStore.get(runId);
  if (!run.ok) return { kind: "inspection-failed", error: run.error };
  if (run.value === null) {
    logWithoutThrowing(ctx.logger, "warn", "hitl: reconciliation for unknown run — skipping", { runId });
    return { kind: "skip" };
  }
  const work = await runHasWork(ctx.decisions, run.value, clock);
  if (!work.ok) return { kind: "inspection-failed", error: work.error };
  return { kind: work.value ? "wake" : "skip" };
};

export const reconcileActiveRuns = async (
  ctx: ReconcileCtx,
): Promise<Result<readonly ReconciliationAttempt[], HostError>> => {
  const { runStore, runQueue, logger } = ctx;
  const active = await runStore.listActiveRunIds();
  if (!active.ok) return active;
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;

  const clock = { nowMs: now.value, hostWindow: ctx.runTtl };
  // Every run's reads start together, so the Redis client pipelines them.
  const inspections = await Promise.all(active.value.map(async (runId) => ({
    runId,
    inspection: await inspectActiveRun(ctx, runId, clock),
  })));
  const attempts: ReconciliationAttempt[] = [];
  for (const { runId, inspection } of inspections) {
    if (inspection.kind === "skip") continue;
    if (inspection.kind === "inspection-failed") {
      attempts.push({ kind: "inspection-failed", runId, error: inspection.error });
      logWithoutThrowing(logger, "error", "hitl: active-run reconciliation inspection failed", {
        runId,
        error: inspection.error.kind,
        message: formatHostError(inspection.error),
      });
      continue;
    }

    const woken = await runQueue.enqueue(runId);
    if (woken.ok) {
      attempts.push({ kind: "woken", runId });
    } else {
      attempts.push({ kind: "wakeup-failed", runId, error: woken.error });
      logWithoutThrowing(logger, "error", "hitl: active-run reconciliation wakeup failed", {
        runId,
        error: woken.error.kind,
        message: formatHostError(woken.error),
      });
    }
  }
  return ok(attempts);
};
