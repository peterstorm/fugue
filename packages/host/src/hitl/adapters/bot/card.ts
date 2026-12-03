/**
 * Bot Framework Adaptive Card builders (ADR-0060) — the IN-Teams review UX.
 *
 * Unlike the webhook transport (which can only link out), a Bot Framework card
 * carries `Action.Execute` buttons whose clicks POST back to the bot endpoint,
 * so a reviewer approves/rejects WITHOUT leaving Teams. Each button submits a
 * `data` payload tagged with our `verb` plus the `(runId, nodeId)` it resolves;
 * the inbound handler maps that to a `HumanAction`.
 *
 * All builders here are PURE and exported so the exact card body — buttons,
 * verb, run/node identity, and the reason input — is unit-testable with no bot,
 * no network. What the card says is the shared notification content
 * (`../notification-content.ts`); this module adds only the bot's controls.
 */

import type { NodeId, RunId } from "@fuguejs/framework";
import type { ReviewNotification } from "../../types.js";
import { adaptiveCard, reviewCardBody } from "../notification-content.js";

/** The `verb` tagging our card actions, so the bot endpoint ignores foreign cards. */
export const REVIEW_VERB = "fugue.review" as const;

/** The decision payload an `Action.Execute` button submits back to the bot. */
interface ReviewActionData {
  readonly verb: typeof REVIEW_VERB;
  readonly runId: string;
  readonly nodeId: string;
  readonly decision: "approve" | "reject";
}

/**
 * Build the Adaptive Card CONTENT for a parked review: the shared review
 * content (the acting principal included, FR-028), two `Action.Execute`
 * buttons (Approve / Reject) tagged with `REVIEW_VERB` + the gate identity, and
 * a `reason` text input the Reject path reads. Exported for assertion.
 */
export const buildReviewCard = (n: ReviewNotification): unknown =>
  adaptiveCard(
    [
      ...reviewCardBody(n),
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
    ],
  );

/**
 * A review a click resolved, as its refreshed card states it: the run and the
 * gate the card was issued for (parsed ids, so the two cannot be swapped or
 * given unparsed wire text), and the outcome line the reviewer reads.
 */
export type ResolvedReview = {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly outcome: string;
};

/**
 * Build the Adaptive Card shown AFTER a decision (the invoke response refreshes
 * the original card in place, so the buttons are replaced by an outcome line).
 */
export const buildResolvedCard = (review: ResolvedReview): unknown =>
  adaptiveCard([
    { type: "TextBlock", size: "Large", weight: "Bolder", text: "Review recorded" },
    { type: "TextBlock", wrap: true, text: review.outcome },
    { type: "TextBlock", isSubtle: true, wrap: true, text: `run \`${review.runId}\` · node \`${review.nodeId}\`` },
  ]);
