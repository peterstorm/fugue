/** How a review ended, as the message that asked for it says so once it is over. Pure, for every transport. */

import { match } from "ts-pattern";
import type { HumanAction, NodeId, RunId } from "@fuguejs/framework";

/** The gate a review message is for. */
export type ReviewGate = { readonly runId: RunId; readonly nodeId: NodeId };

/** A gate's decision as its message states it. */
export type ShownDecision = ReviewGate & {
  readonly action: HumanAction;
  /** Who decided, as the message names them. */
  readonly by: string;
};

export type ReviewOutcome =
  | { readonly kind: "decided"; readonly decision: ShownDecision }
  /** Its review closed undecided (ADR-0137). */
  | { readonly kind: "expired"; readonly gate: ReviewGate };

const decisionText = ({ action, by }: ShownDecision): string =>
  match(action)
    .with({ kind: "approve" }, () => `Approved by ${by}.`)
    .with({ kind: "approve-with-edit" }, () => `Approved with an edited output by ${by}.`)
    .with({ kind: "reject" }, () => `Rejected by ${by}.`)
    .with({ kind: "reroute" }, ({ targetNodeId }) => `Sent back to node \`${targetNodeId}\` by ${by}.`)
    .exhaustive();

/** What replaces a review message, and its buttons. */
export type ClosedReview = ReviewGate & { readonly title: string; readonly text: string };

export const closedReviewOf = (outcome: ReviewOutcome): ClosedReview =>
  match(outcome)
    .returnType<ClosedReview>()
    .with({ kind: "decided" }, ({ decision }) => ({
      runId: decision.runId,
      nodeId: decision.nodeId,
      title: "Review recorded",
      text: decisionText(decision),
    }))
    .with({ kind: "expired" }, ({ gate: { runId, nodeId } }) => ({
      runId,
      nodeId,
      title: "Review closed",
      text: "Nobody decided it in time, so the run has ended.",
    }))
    .exhaustive();
