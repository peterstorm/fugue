/** Start a durable run: seed its checkpoint, admit it to the queue, establish and persist it, then request its first wakeup. */

import { match } from "ts-pattern";
import { err, ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { EstablishForRecordFailure } from "../domain/delegated-custody-contract.js";
import type { AdmittedRun, BoundAuthority } from "../domain/run-authority-contract.js";
import type { RunStorePort } from "./ports.js";
import type { QueuedRunRecord } from "./types.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { decideQueuedRunAdmission } from "./queued-run-admission.js";
import type { QueuedRunAdmission } from "./queued-run-admission.js";
import { readRunTimestamp, requestDirectWakeup } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";

type StartCtx = Pick<HitlRunContext, "runStore" | "runQueue" | "executor" | "clock" | "runAuthority" | "runTtl" | "admission" | "logger">;

/**
 * Queue-depth admission (ADR-0074, FR-032/SC-011 for the durable path): a HITL
 * run returns 202 and continues durably, so the supervisor's request-scoped
 * `maxConcurrentRuns` slot cannot bound it. Gated after the DAG is validated
 * (an unknown DAG still 404s) and before the run is created (a refused run
 * consumes no slot).
 *
 * Soft ceiling by design: the per-tenant Redis ACL denies `eval`/Lua
 * (ADR-0067), so this is a non-atomic check-then-create; concurrent starters
 * can overshoot by at most their number, self-healing as runs settle. A
 * counter-based hard ceiling would add a counter-vs-SET invariant that drifts
 * on crashes.
 */
const admitQueuedRun = async (
  runStore: RunStorePort,
  admission: QueuedRunAdmission,
): Promise<Result<void, HostError>> => {
  if (admission.kind === "unlimited") return ok(undefined);
  const active = await runStore.countActiveRuns();
  return active.ok ? decideQueuedRunAdmission(admission, active.value) : active;
};

/**
 * The record of an admitted run, storing only the bare established authority
 * (IN-6). Runs inside `establishForRecord`, so a failed create is an abandoned
 * establishment the lifecycle releases.
 */
const persistQueuedRun = async (
  ctx: StartCtx,
  admitted: AdmittedRun,
  input: unknown,
  checkpoint: string,
  bound: BoundAuthority,
): Promise<Result<RunId, HostError>> => {
  const timestamp = readRunTimestamp(ctx.clock);
  if (!timestamp.ok) return timestamp;
  const record: QueuedRunRecord = {
    runId: bound.runId,
    dagId: admitted.dagId,
    ownerTeam: admitted.ownerTeam,
    input,
    authority: bound.authority,
    status: { kind: "queued" },
    checkpoint,
    createdAtMs: timestamp.value,
    updatedAtMs: timestamp.value,
  };

  const created = await ctx.runStore.create(record);
  if (!created.ok) return created;
  if (created.value.kind === "publication-uncertain") {
    logWithoutThrowing(ctx.logger, "error", "hitl: run creation acknowledgement was lost — treating run as accepted", {
      runId: record.runId,
      dagId: record.dagId,
    });
  }
  return ok(record.runId);
};

const startFailureOf = (failure: EstablishForRecordFailure): HostError =>
  match(failure)
    .returnType<HostError>()
    .with({ kind: "refused" }, ({ refusal }) => ({ kind: "run-authority-refused", refusal }))
    .with({ kind: "persist-failed" }, ({ error }) => error)
    .exhaustive();

export const startRun = async (
  ctx: StartCtx,
  admitted: AdmittedRun,
  input: unknown,
): Promise<Result<{ runId: RunId }, HostError>> => {
  const seeded = await ctx.executor.seedCheckpoint(admitted.dagId, input);
  if (!seeded.ok) return seeded;

  const queued = await admitQueuedRun(ctx.runStore, ctx.admission);
  if (!queued.ok) return queued;

  const started = await ctx.runAuthority.establishForRecord(admitted, ctx.runTtl, (bound) =>
    persistQueuedRun(ctx, admitted, input, seeded.value, bound),
  );
  if (!started.ok) return err(startFailureOf(started.error));
  const runId = started.value;

  await requestDirectWakeup(
    ctx,
    runId,
    "hitl: run accepted but initial wakeup failed — reconciliation will retry",
  );

  return ok({ runId });
};
