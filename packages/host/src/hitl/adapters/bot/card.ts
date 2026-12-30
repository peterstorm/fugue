/**
 * Bot Framework Adaptive Card builders (ADR-0060): the in-Teams review UX.
 * `Action.Execute` buttons POST back to the bot endpoint with our `verb` and
 * the `(runId, nodeId)` they resolve. The card text is the shared notification
 * content; this module adds only the bot's controls.
 */

import { match } from "ts-pattern";
import type { HumanAction } from "@fuguejs/framework";
import type { ReviewNotification } from "../../types.js";
import { adaptiveCard, openReviewAction, reviewCardBody } from "../notification-content.js";
import type { ReviewPageLink } from "../notification-content.js";
import type { ReviewGate } from "./ports.js";

/** Tags our card actions, so the bot endpoint ignores foreign cards. */
export const REVIEW_VERB = "fugue.review" as const;

interface ReviewActionData {
  readonly verb: typeof REVIEW_VERB;
  readonly runId: string;
  readonly nodeId: string;
  readonly decision: "approve" | "reject";
}

export const buildReviewCard = (n: ReviewNotification, page?: ReviewPageLink): unknown =>
  adaptiveCard(
    [
      ...reviewCardBody(n, page),
      { type: "Input.Text", id: "reason", isMultiline: true, placeholder: "Reason (required to reject)" },
    ],
    [
      {
        type: "Action.Execute",
        title: "Approve",
        style: "positive",
        verb: REVIEW_VERB,
        data: { verb: REVIEW_VERB, runId: n.runId, nodeId: n.nodeId, decision: "approve" } satisfies ReviewActionData,
      },
      {
        type: "Action.Execute",
        title: "Reject",
        style: "destructive",
        verb: REVIEW_VERB,
        data: { verb: REVIEW_VERB, runId: n.runId, nodeId: n.nodeId, decision: "reject" } satisfies ReviewActionData,
      },
      ...(page === undefined ? [] : [openReviewAction(page(n.runId))]),
    ],
  );

export type ResolvedReview = ReviewGate & { readonly outcome: string };

/** A gate's decision as its card states it. */
export type ShownDecision = ReviewGate & {
  readonly action: HumanAction;
  /** Who decided, as the card names them. */
  readonly by: string;
};

/** A card without buttons: its review is over. */
const closedCard = (title: string, review: ResolvedReview): unknown =>
  adaptiveCard([
    { type: "TextBlock", size: "Large", weight: "Bolder", text: title },
    { type: "TextBlock", wrap: true, text: review.outcome },
    { type: "TextBlock", isSubtle: true, wrap: true, text: `run \`${review.runId}\` · node \`${review.nodeId}\`` },
  ]);

/** Replaces the review card, and its buttons, with the outcome. */
export const buildResolvedCard = (review: ResolvedReview): unknown => closedCard("Review recorded", review);

/** Replaces a card whose review closed undecided (ADR-0137). */
export const buildExpiredCard = ({ runId, nodeId }: ReviewGate): unknown =>
  closedCard("Review closed", { runId, nodeId, outcome: "Nobody decided it in time, so the run has ended." });

const outcomeOf = (action: HumanAction, by: string): string =>
  match(action)
    .with({ kind: "approve" }, () => `Approved by ${by}.`)
    .with({ kind: "approve-with-edit" }, () => `Approved with an edited output by ${by}.`)
    .with({ kind: "reject" }, () => `Rejected by ${by}.`)
    .with({ kind: "reroute" }, ({ targetNodeId }) => `Sent back to node \`${targetNodeId}\` by ${by}.`)
    .exhaustive();

export const buildDecidedCard = ({ runId, nodeId, action, by }: ShownDecision): unknown =>
  buildResolvedCard({ runId, nodeId, outcome: outcomeOf(action, by) });
