/**
 * Reading what a suspended run has under review (ADR-0123). A notification
 * shows only the start of a long output, so whoever may decide the gate can
 * read all of it here first.
 *
 * The caller is authorized before the output is read, by the rule an approval
 * uses. Each read, and each refusal, leaves one audit record without the output.
 */

import { err, ok } from "@fuguejs/framework";
import type { DagId, NodeId, NonEmptyString, Result, RunId } from "@fuguejs/framework";
import type { AuthIdentity } from "../domain/auth.js";
import { formatHostError, internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/run-authority-contract.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { authorizeApproval } from "./decision.js";
import { httpApproverOf } from "./identity.js";
import type { RunStorePort } from "./ports.js";
import { parseStoredCheckpoint } from "./run-store-job.js";
import type { ActingPrincipal, HttpApproverRef, RunRecord, RunView } from "./types.js";

/** Everything a reviewer decides on, the output whole. */
export type GateReview = {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  readonly prompt: NonEmptyString;
  readonly executesAs: ActingPrincipal;
  readonly output: unknown;
};

export type ReviewAnswer =
  | { readonly outcome: "shown"; readonly review: GateReview }
  | { readonly outcome: "not-pending" | "unauthorized"; readonly view: RunView }
  | { readonly outcome: "run-unknown" };

/** One `hitl-review-read` audit payload. It never carries the output. */
export type ReviewReadAuditRecord = {
  readonly runId: RunId;
  readonly atMs: EpochMs;
  readonly approver: HttpApproverRef;
} & ({ readonly outcome: "shown"; readonly nodeId: NodeId } | { readonly outcome: "unauthorized" });

type OutputUnderReview =
  | { readonly kind: "at-gate"; readonly output: unknown }
  /** The run has moved on from the gate, so its checkpoint is past it. */
  | { readonly kind: "elsewhere" };

/** The output a stored run has under review at `nodeId`; an unreadable checkpoint is an error. */
export const outputUnderReview = (
  record: Pick<RunRecord, "runId" | "checkpoint">,
  nodeId: NodeId,
): Result<OutputUnderReview, HostError> => {
  const checkpoint = parseStoredCheckpoint(record.runId, record.checkpoint);
  if (!checkpoint.ok) return checkpoint;
  const { state } = checkpoint.value;
  return ok(state.kind === "suspended" && state.nodeId === nodeId ? { kind: "at-gate", output: state.output } : { kind: "elsewhere" });
};

export interface ReviewReader {
  readonly runStore: Pick<RunStorePort, "get">;
  readonly viewRun: (nowMs: EpochMs) => Promise<Result<RunView | null, HostError>>;
  readonly logger: LogPort | undefined;
  readonly audit: LogPort | undefined;
}

const suspendedAt = (view: RunView): { readonly nodeId: NodeId; readonly prompt: NonEmptyString } | undefined =>
  view.record.status.kind === "suspended" ? view.record.status : undefined;

/**
 * The run left the gate between its status and its checkpoint being read, or
 * the two disagree. Only a second look at the status tells which.
 */
const movedOnOrTorn = async (reader: ReviewReader, runId: RunId, nodeId: NodeId, nowMs: EpochMs): Promise<Result<ReviewAnswer, HostError>> => {
  const again = await reader.viewRun(nowMs);
  if (!again.ok) return again;
  if (again.value === null) return ok({ outcome: "run-unknown" });
  return suspendedAt(again.value)?.nodeId === nodeId
    ? err(internalInvariantViolated(`run '${runId}' is suspended at '${nodeId}' but its checkpoint is not`, { runId, nodeId }))
    : ok({ outcome: "not-pending", view: again.value });
};

const answerReview = async (reader: ReviewReader, runId: RunId, identity: AuthIdentity, nowMs: EpochMs): Promise<Result<ReviewAnswer, HostError>> => {
  const viewed = await reader.viewRun(nowMs);
  if (!viewed.ok) return viewed;
  const view = viewed.value;
  if (view === null) return ok({ outcome: "run-unknown" });
  if (!authorizeApproval(identity, view.record.ownerTeam).ok) return ok({ outcome: "unauthorized", view });
  const gate = suspendedAt(view);
  if (gate === undefined) return ok({ outcome: "not-pending", view });

  const stored = await reader.runStore.get(runId);
  if (!stored.ok) return stored;
  if (stored.value === null) return ok({ outcome: "run-unknown" });
  const under = outputUnderReview(stored.value, gate.nodeId);
  if (!under.ok) return under;
  if (under.value.kind === "elsewhere") return movedOnOrTorn(reader, runId, gate.nodeId, nowMs);
  return ok({
    outcome: "shown",
    review: { runId, dagId: view.record.dagId, nodeId: gate.nodeId, prompt: gate.prompt, executesAs: view.executesAs, output: under.value.output },
  });
};

const auditOf = (answer: ReviewAnswer, runId: RunId, approver: HttpApproverRef, atMs: EpochMs): ReviewReadAuditRecord | undefined => {
  if (answer.outcome === "shown") return { runId, atMs, approver, outcome: "shown", nodeId: answer.review.nodeId };
  return answer.outcome === "unauthorized" ? { runId, atMs, approver, outcome: "unauthorized" } : undefined;
};

/** A failure is logged here with its detail: the HTTP surface discloses a server fault only generically. */
export const readReview = async (
  reader: ReviewReader,
  runId: RunId,
  identity: AuthIdentity,
  now: Result<EpochMs, HostError>,
): Promise<Result<ReviewAnswer, HostError>> => {
  const answered = now.ok ? await answerReview(reader, runId, identity, now.value) : now;
  if (!answered.ok) {
    logWithoutThrowing(reader.logger, "error", "hitl: review read failed", {
      runId,
      error: answered.error.kind,
      message: formatHostError(answered.error),
    });
    return answered;
  }
  const record = now.ok ? auditOf(answered.value, runId, httpApproverOf(identity), now.value) : undefined;
  if (record !== undefined) logWithoutThrowing(reader.audit, "info", "hitl-review-read", record);
  return answered;
};
