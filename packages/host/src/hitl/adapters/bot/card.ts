/**
 * Bot Framework Adaptive Card builders (ADR-0060): the in-Teams review UX.
 * `Action.Execute` buttons POST back to the bot endpoint with our `verb` and
 * the gate and the opening of it they resolve. The card text is the shared notification
 * content; this module adds only the bot's controls.
 */

import type { ReviewNotification } from "../../types.js";
import { adaptiveCard, markdownOf, openReviewAction, reviewCardBody } from "../notification-content.js";
import type { ReviewPageLink } from "../notification-blocks.js";
import { closedReviewOf } from "../review-outcome.js";
import type { ReviewOutcome, ShownDecision } from "../review-outcome.js";

/** Tags our card actions, so the bot endpoint ignores foreign cards. */
export const REVIEW_VERB = "fugue.review" as const;

interface ReviewActionData {
  readonly verb: typeof REVIEW_VERB;
  readonly runId: string;
  readonly nodeId: string;
  readonly opening: string;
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
        data: { verb: REVIEW_VERB, runId: n.runId, nodeId: n.nodeId, opening: n.opening, decision: "approve" } satisfies ReviewActionData,
      },
      {
        type: "Action.Execute",
        title: "Reject",
        style: "destructive",
        verb: REVIEW_VERB,
        data: { verb: REVIEW_VERB, runId: n.runId, nodeId: n.nodeId, opening: n.opening, decision: "reject" } satisfies ReviewActionData,
      },
      ...(page === undefined ? [] : [openReviewAction(page(n.runId))]),
    ],
  );

/** Replaces the review card, and its buttons, with how its review ended. */
export const buildClosedCard = (outcome: ReviewOutcome): unknown => {
  const { title, spans, runId, nodeId } = closedReviewOf(outcome);
  return adaptiveCard([
    { type: "TextBlock", size: "Large", weight: "Bolder", text: title },
    { type: "TextBlock", wrap: true, text: markdownOf(spans) },
    { type: "TextBlock", isSubtle: true, wrap: true, text: markdownOf(["run ", { code: runId }, " · node ", { code: nodeId }]) },
  ]);
};

export const buildDecidedCard = (decision: ShownDecision): unknown => buildClosedCard({ kind: "decided", decision });
