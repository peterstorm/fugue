/**
 * What the HITL run service takes and answers, apart from the modules that
 * implement it: its HTTP and bot callers import these, and an operation can be
 * reshaped without touching them.
 */

import type { DecisionAttemptOutcome, ReviewOpening, RunView, ActingPrincipal } from "./types.js";
import type { DelegatedHeader, RunAuthorityIdentity } from "../domain/run-authority-contract.js";
import type { RunId, DagId, NodeId, NonEmptyString } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { AgentClientId } from "../domain/auth.js";
import type { EpochMs } from "../domain/primitives.js";
import type {
  DelegatedAudienceAnswer,
  RunAuthorityLifecycle,
  VerifyReauthorizationFn,
} from "../domain/delegated-custody-contract.js";

/**
 * What one approval attempt came to (FR-028), with the run as the attempt read
 * it. An attempt at a run the store does not hold is `run-unknown` whatever
 * approver it named (a refusal needs a team to refuse against); its audit
 * record keeps the outcome the attempt came to.
 */
export type ApprovalAnswer =
  | { readonly outcome: Extract<DecisionAttemptOutcome, "accepted" | "duplicate" | "not-pending" | "unauthorized">; readonly view: RunView }
  | { readonly outcome: "run-unknown" };

/**
 * What one cancellation request came to (`POST /runs/:runId/cancel`, #237).
 * `accepted` wrote cancelled; `duplicate` found the run already cancelled;
 * `already-ended` left a completed or failed run untouched.
 */
export type CancelAnswer =
  | { readonly outcome: "accepted" | "duplicate" | "already-ended"; readonly view: RunView }
  | { readonly outcome: "unauthorized"; readonly view: RunView }
  | { readonly outcome: "run-unknown" };

/** Who presents for a parked run, and the delegated header they present (parsed, never verified). */
export type ReauthorizationPresentation = { readonly identity: RunAuthorityIdentity; readonly header: DelegatedHeader };

export type ReconciliationAttempt =
  | { readonly kind: "woken"; readonly runId: RunId }
  | { readonly kind: "wakeup-failed"; readonly runId: RunId; readonly error: HostError }
  | { readonly kind: "inspection-failed"; readonly runId: RunId; readonly error: HostError };

/** Everything a reviewer decides on, the output whole. */
export type GateReview = {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
  /** For the decision to name, so it cannot land on a later output at the same gate (ADR-0139). */
  readonly opening: ReviewOpening;
  readonly prompt: NonEmptyString;
  /** When it closes undecided and the run ends. */
  readonly openUntil: EpochMs;
  readonly executesAs: ActingPrincipal;
  readonly output: unknown;
  /** The DAG-chosen review text made once when the gate parked (ADR-0148); absent means JSON is shown. */
  readonly text?: string;
};

/** A review that waits for a decision, as a decision names it; its output is not here. */
export type OpenReview = Pick<GateReview, "runId" | "dagId" | "nodeId" | "opening" | "prompt" | "openUntil">;

export type ReviewAnswer =
  | { readonly outcome: "shown"; readonly review: GateReview }
  | { readonly outcome: "not-pending" | "unauthorized"; readonly view: RunView }
  | { readonly outcome: "run-unknown" };

/**
 * What the service needs of the run-authority owner (AD-13, INV-4 sibling).
 * `delegatedAudience` (INV-5 sibling) is what a parked run's view and notice name.
 */
export type HitlRunAuthority = {
  readonly lifecycle: Pick<RunAuthorityLifecycle, "establishForRecord" | "endRun" | "reauthorize">;
  readonly verifyReauthorization: VerifyReauthorizationFn;
  readonly delegatedAudience: (agent: AgentClientId) => DelegatedAudienceAnswer;
};
