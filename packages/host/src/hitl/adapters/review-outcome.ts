/** How a review ended, as the message that asked for it says so once it is over. Pure, for every transport. */

import { match } from "ts-pattern";
import type { HumanAction, NodeId, RunId } from "@fuguejs/framework";
import type { ReviewOpening } from "../types.js";
import type { Span } from "./notification-blocks.js";

/** The gate a review message is for. */
export type ReviewGate = { readonly runId: RunId; readonly nodeId: NodeId };

/** One opening of the gate: what a message's buttons decide, and nothing later at the same gate. */
export type OpenReview = ReviewGate & { readonly opening: ReviewOpening };

/** A gate's decision as its message states it. */
export type ShownDecision = ReviewGate & {
  readonly action: HumanAction;
  /** Who decided, as the message names them. */
  readonly by: string;
};

export type ReviewOutcome =
  | { readonly kind: "decided"; readonly decision: ShownDecision }
  /** Its review closed undecided (ADR-0137). */
  | { readonly kind: "expired"; readonly gate: ReviewGate }
  /** Its run was withdrawn while the review was open (#237). */
  | { readonly kind: "cancelled"; readonly gate: ReviewGate };

const decisionSpans = ({ action, by }: ShownDecision): readonly Span[] =>
  match(action)
    .returnType<readonly Span[]>()
    .with({ kind: "approve" }, () => [`Approved by ${by}.`])
    .with({ kind: "approve-with-edit" }, () => [`Approved with an edited output by ${by}.`])
    .with({ kind: "reject" }, () => [`Rejected by ${by}.`])
    .with({ kind: "reroute" }, ({ targetNodeId }) => ["Sent back to node ", { code: targetNodeId }, ` by ${by}.`])
    .exhaustive();

/** What replaces a review message, and its buttons. */
export type ClosedReview = ReviewGate & { readonly title: string; readonly spans: readonly Span[] };

export const closedReviewOf = (outcome: ReviewOutcome): ClosedReview =>
  match(outcome)
    .returnType<ClosedReview>()
    .with({ kind: "decided" }, ({ decision }) => ({
      runId: decision.runId,
      nodeId: decision.nodeId,
      title: "Review recorded",
      spans: decisionSpans(decision),
    }))
    .with({ kind: "expired" }, ({ gate: { runId, nodeId } }) => ({
      runId,
      nodeId,
      title: "Review closed",
      spans: ["Nobody decided it in time, so the run has ended."],
    }))
    .with({ kind: "cancelled" }, ({ gate: { runId, nodeId } }) => ({
      runId,
      nodeId,
      title: "Review withdrawn",
      spans: ["The run was cancelled, so this review was withdrawn."],
    }))
    .exhaustive();
