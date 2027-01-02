/**
 * Bot Framework review notifier (ADR-0060): posts the interactive review card,
 * or a notice without buttons (AD-13, ADR-0131), proactively into the owning
 * team's Teams conversation. Same `HumanReviewNotifierPort` as the
 * webhook transport.
 *
 * A missing team reference is `notification-failed` (FR-041, confidentiality):
 * delivery never falls back to a default channel that may belong to another
 * team. The review hook retries; an undelivered review does not park and the
 * run fails when the node's retries run out (ADR-0060, durable-delivery amendment).
 *
 * A decision made in Teams is shown by the click's own handler, which knows the
 * clicker's name; this notifier shows the others, and finishes a click the host
 * stopped in the middle of.
 */

import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { HostError } from "../../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../../ports.js";
import type { ReauthorizationNotice, ReviewNotification, RunFailedNotice, RunNotification } from "../../types.js";
import { deciderDisplayOf } from "../../approval-display.js";
import { adaptiveCard, cardMessage, notificationContentOf } from "../notification-content.js";
import { notificationSummaryOf } from "../notification-blocks.js";
import type { ReviewPageLink } from "../notification-blocks.js";
import { buildReviewCard } from "./card.js";
import type { ConversationStorePort, BotConnectorPort } from "./ports.js";
import type { ReviewCards } from "./review-cards.js";

/** `summary` is what Teams shows in the notification. As `text` it was posted as a second message, apart from its card. */
const proactiveMessage = (summary: string, card: unknown): unknown => ({ ...cardMessage(card), summary });

export const buildReviewMessage = (n: ReviewNotification, page?: ReviewPageLink): unknown =>
  proactiveMessage(notificationSummaryOf(n), buildReviewCard(n, page));

/** A notice's card has no buttons: nothing on it is decided in Teams. */
export const buildNoticeMessage = (n: ReauthorizationNotice | RunFailedNotice): unknown => {
  const { summary, body } = notificationContentOf(n);
  return proactiveMessage(summary, adaptiveCard(body));
};

export const buildRunMessage = (n: RunNotification, page?: ReviewPageLink): unknown =>
  match(n)
    .with({ kind: "review" }, (review) => buildReviewMessage(review, page))
    .with({ kind: "reauthorization-required" }, { kind: "run-failed" }, buildNoticeMessage)
    .exhaustive();

export const createBotFrameworkNotifier = (deps: {
  readonly connector: BotConnectorPort;
  readonly conversations: ConversationStorePort;
  readonly cards: ReviewCards;
  readonly reviewPage?: ReviewPageLink | undefined;
}): HumanReviewNotifierPort => ({
  async notify(notification): Promise<Result<void, HostError>> {
    // The preview renderer is total, but any residual build throw maps to
    // `notification-failed` instead of escaping as a raw rejection.
    let activity: unknown;
    try {
      activity = buildRunMessage(notification, deps.reviewPage);
    } catch (e) {
      return err({
        kind: "notification-failed",
        operation: `bot proactive send: card build failed: ${safeErrorMessage(e)}`,
      });
    }

    const refRes = await deps.conversations.getTeamReference(notification.ownerTeam);
    if (!refRes.ok) return err(refRes.error);
    if (refRes.value === null) {
      return err({
        kind: "notification-failed",
        operation: `bot proactive send: no conversation reference for owning team '${notification.ownerTeam}'`,
      });
    }
    const sent = await deps.connector.sendToConversation(refRes.value, activity);
    if (!sent.ok) return sent;
    if (notification.kind === "review") await deps.cards.keep(notification, sent.value);
    return ok(undefined);
  },
  async showDecision({ runId, nodeId, decision }) {
    const shown = { runId, nodeId, action: decision.action, by: deciderDisplayOf(decision) };
    await (decision.channel === "teams" ? deps.cards.finishClick(shown) : deps.cards.showDecision(shown));
  },
  showExpired: (gate) => deps.cards.showExpired(gate),
  showCancelled: (gate) => deps.cards.showCancelled(gate),
});
