/**
 * Bot Framework review notifier (ADR-0060): posts the interactive review card,
 * or a re-authorization notice (AD-13) without buttons, proactively into the
 * owning team's Teams conversation. Same `HumanReviewNotifierPort` as the
 * webhook transport.
 *
 * A missing team reference is `notification-failed` (FR-041, confidentiality):
 * delivery never falls back to a default channel that may belong to another
 * team. The review hook retries; an undelivered review does not park and the
 * run fails when the node's retries run out (ADR-0060, durable-delivery amendment).
 */

import { err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../../ports.js";
import type { ReauthorizationNotice, ReviewNotification, RunNotification } from "../../types.js";
import { ADAPTIVE_CARD_CONTENT_TYPE, adaptiveCard, notificationContentOf, notificationSummaryOf } from "../notification-content.js";
import type { ReviewPageLink } from "../notification-content.js";
import { buildReviewCard } from "./card.js";
import type { ConversationStorePort, BotConnectorPort } from "./ports.js";

const proactiveMessage = (summary: string, card: unknown): unknown => ({
  type: "message",
  text: summary,
  attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, content: card }],
});

/** The summary text names the principal the gated step acts as (FR-028). */
export const buildReviewMessage = (n: ReviewNotification, page?: ReviewPageLink): unknown =>
  proactiveMessage(notificationSummaryOf(n), buildReviewCard(n, page));

export const buildReauthorizationMessage = (n: ReauthorizationNotice): unknown => {
  const { summary, body } = notificationContentOf(n);
  return proactiveMessage(summary, adaptiveCard(body));
};

export const buildRunMessage = (n: RunNotification, page?: ReviewPageLink): unknown =>
  n.kind === "reauthorization-required" ? buildReauthorizationMessage(n) : buildReviewMessage(n, page);

export const createBotFrameworkNotifier = (deps: {
  readonly connector: BotConnectorPort;
  readonly conversations: ConversationStorePort;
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
    return deps.connector.sendToConversation(refRes.value, activity);
  },
});
