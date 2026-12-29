/**
 * Wake every active run that has something to do and lost its wakeup.
 *
 * A run a worker holds has not lost it. A wakeup for one only fails to get the
 * lease and puts itself back every second until it is free, so a sweep that sent
 * them would add one more such wakeup each time (ADR-0134).
 */

import { match } from "ts-pattern";
import { ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import { formatHostError } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/primitives.js";
import { reauthorizationWindowOpen } from "./run-view.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { readEpochMs } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";
import type { ReconciliationAttempt } from "./run-service-contract.js";

type ReconcileCtx = Pick<HitlRunContext, "runStore" | "decisions" | "runQueue" | "clock" | "logger">;
type InspectCtx = Pick<HitlRunContext, "runStore" | "decisions" | "runQueue" | "logger">;

type ActiveRunInspection =
  | { readonly kind: "wake" }
  | { readonly kind: "skip" }
  | { readonly kind: "inspection-failed"; readonly error: HostError };

const inspectActiveRun = async (
  ctx: InspectCtx,
  runId: RunId,
  nowMs: EpochMs,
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
  const record = run.value;
  return match(record.status)
    .returnType<Promise<ActiveRunInspection>>()
    .with({ kind: "queued" }, { kind: "running" }, { kind: "reauthorized" }, async () => ({ kind: "wake" }))
    // A parked gate wakes only once a decision is durably recorded.
    .with({ kind: "suspended" }, async ({ nodeId }) => {
      const decision = await ctx.decisions.getDecision(runId, nodeId);
      if (!decision.ok) return { kind: "inspection-failed", error: decision.error };
      return decision.value === null ? { kind: "skip" } : { kind: "wake" };
    })
    // Parked until its initiator re-authorizes; once its window closed, the wake expires it (AS-027).
    .with({ kind: "awaiting-reauthorization" }, async () =>
      reauthorizationWindowOpen(record, nowMs) ? { kind: "skip" } : { kind: "wake" },
    )
    .with({ kind: "completed" }, { kind: "failed" }, async () => ({ kind: "skip" }))
    .exhaustive();
};

export const reconcileActiveRuns = async (
  ctx: ReconcileCtx,
): Promise<Result<readonly ReconciliationAttempt[], HostError>> => {
  const { runStore, runQueue, logger } = ctx;
  const active = await runStore.listActiveRunIds();
  if (!active.ok) return active;
  const now = readEpochMs(ctx.clock);
  if (!now.ok) return now;

  const attempts: ReconciliationAttempt[] = [];
  for (const runId of active.value) {
    const inspection = await inspectActiveRun(ctx, runId, now.value);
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
