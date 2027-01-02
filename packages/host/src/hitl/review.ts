/**
 * Reading what a suspended run has under review (ADR-0123). A notification
 * shows only the start of a long output, so whoever may decide the gate can
 * read all of it here first.
 *
 * The caller is authorized before the output is read, by the rule an approval
 * uses. Each output shown and each unauthorized caller leaves one audit record,
 * without the output; other answers leave none.
 */

import { err, ok } from "@fuguejs/framework";
import type { NodeId, Result, RunId } from "@fuguejs/framework";
import type { AuthIdentity } from "../domain/auth.js";
import { formatHostError, internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/primitives.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import type { LogPort } from "../ports.js";
import { authorizeApproval } from "./decision.js";
import { httpApproverOf } from "./identity.js";
import type { DecisionStorePort, RunStorePort } from "./ports.js";
import { sameSuspension } from "./review-window.js";
import { parseStoredCheckpoint } from "./stored-checkpoint.js";
import type { HttpApproverRef, RunRecord, RunView } from "./types.js";
import type { GateReview, ReviewAnswer } from "./run-service-contract.js";

/** One `hitl-review-read` audit payload. It never carries the output. */
export type ReviewReadAuditRecord = {
  readonly runId: RunId;
  readonly atMs: EpochMs;
  readonly approver: HttpApproverRef;
} & ({ readonly outcome: "shown"; readonly nodeId: NodeId } | { readonly outcome: "unauthorized" });

type OutputUnderReview =
  | { readonly kind: "at-gate"; readonly output: unknown }
  /** The checkpoint is not suspended at this gate: the run moved on, or the record disagrees with its status. */
  | { readonly kind: "elsewhere" };

/** The output a stored run has under review at `nodeId`; an unreadable checkpoint is an error. */
const outputUnderReview = (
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
  readonly decisions: Pick<DecisionStorePort, "getOpening" | "getReviewText">;
  readonly viewRun: (runId: RunId, nowMs: EpochMs) => Promise<Result<RunView | null, HostError>>;
  readonly logger: LogPort | undefined;
  readonly audit: LogPort;
}

const suspendedAt = (view: RunView): Pick<GateReview, "nodeId" | "prompt" | "openUntil"> | undefined => {
  if (!("openUntil" in view)) return undefined;
  const { record: { status: { nodeId, prompt } }, openUntil } = view;
  return { nodeId, prompt, openUntil };
};

/**
 * The status, the opening and the checkpoint are three reads, so the run can
 * leave the gate between them. It is then read again from the start: each new
 * turn needs the run to have parked anew since `earlier`, so this ends. Over an
 * unchanged status, a gate without an opening is closed, and a checkpoint
 * elsewhere is a torn record.
 *
 * The opening is read before the output. A gate opens again only after the
 * checkpoint that left it is stored, so an output read later is never older
 * than the opening named beside it (ADR-0139). A newer one is safe: a decision
 * naming the earlier opening is refused.
 */
const answerReview = async (
  reader: ReviewReader,
  runId: RunId,
  identity: AuthIdentity,
  nowMs: EpochMs,
  earlier?: RunView,
): Promise<Result<ReviewAnswer, HostError>> => {
  const viewed = await reader.viewRun(runId, nowMs);
  if (!viewed.ok) return viewed;
  const view = viewed.value;
  if (view === null) return ok({ outcome: "run-unknown" });
  if (!authorizeApproval(identity, view.record.ownerTeam).ok) return ok({ outcome: "unauthorized", view });
  const gate = suspendedAt(view);
  if (gate === undefined) return ok({ outcome: "not-pending", view });
  if (nowMs >= gate.openUntil) return ok({ outcome: "not-pending", view });
  const { nodeId } = gate;
  const unchanged = earlier !== undefined && sameSuspension(earlier.record, view.record);

  const opening = await reader.decisions.getOpening(runId, nodeId);
  if (!opening.ok) return opening;
  if (opening.value === null) {
    return unchanged ? ok({ outcome: "not-pending", view }) : answerReview(reader, runId, identity, nowMs, view);
  }

  const stored = await reader.runStore.get(runId);
  if (!stored.ok) return stored;
  if (stored.value === null) return ok({ outcome: "run-unknown" });
  const under = outputUnderReview(stored.value, nodeId);
  if (!under.ok) return under;
  if (under.value.kind === "elsewhere") {
    return unchanged
      ? err(internalInvariantViolated(`run '${runId}' is suspended at '${nodeId}' but its checkpoint is not`, { runId, nodeId }))
      : answerReview(reader, runId, identity, nowMs, view);
  }
  const text = reader.decisions.getReviewText === undefined ? ok(null) : await reader.decisions.getReviewText(runId, nodeId, opening.value);
  if (!text.ok) return text;
  return ok({
    outcome: "shown",
    review: {
      runId, dagId: view.record.dagId, ...gate, opening: opening.value, executesAs: view.executesAs, output: under.value.output,
      ...(text.value === null ? {} : { text: text.value }),
    },
  });
};

const auditOf = (answer: ReviewAnswer, runId: RunId, approver: HttpApproverRef, atMs: EpochMs): ReviewReadAuditRecord | undefined => {
  if (answer.outcome === "shown") return { runId, atMs, approver, outcome: "shown", nodeId: answer.review.nodeId };
  return answer.outcome === "unauthorized" ? { runId, atMs, approver, outcome: "unauthorized" } : undefined;
};

/** A failure is logged here with its detail: the HTTP surface discloses a server fault only generically. */
const logged = (reader: ReviewReader, runId: RunId, error: HostError): Result<never, HostError> => {
  logWithoutThrowing(reader.logger, "error", "hitl: review read failed", { runId, error: error.kind, message: formatHostError(error) });
  return err(error);
};

export const readReview = async (
  reader: ReviewReader,
  runId: RunId,
  identity: AuthIdentity,
  now: Result<EpochMs, HostError>,
): Promise<Result<ReviewAnswer, HostError>> => {
  if (!now.ok) return logged(reader, runId, now.error);
  const answered = await answerReview(reader, runId, identity, now.value);
  if (!answered.ok) return logged(reader, runId, answered.error);
  const record = auditOf(answered.value, runId, httpApproverOf(identity), now.value);
  if (record !== undefined) logWithoutThrowing(reader.audit, "info", "hitl-review-read", record);
  return answered;
};
