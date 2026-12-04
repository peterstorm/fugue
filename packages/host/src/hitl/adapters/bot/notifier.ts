/**
 * Bot Framework review notifier (ADR-0060) — posts the interactive review card
 * proactively into the Teams conversation the bot was added to, and a run's
 * re-authorization notice (AD-13) the same way, as a card without buttons. Implements the
 * same `HumanReviewNotifierPort` as the webhook transport, so the engine is
 * unchanged; only delivery + the in-Teams Approve/Reject buttons differ.
 *
 * A notification before the bot has been added anywhere (no stored conversation
 * reference) surfaces `notification-failed`. The review hook logs it and
 * retries; a review whose card is never delivered does not park, and the run
 * fails when the node's retries run out (ADR-0060, durable-delivery amendment).
 *
 * Per-team routing (FR-041, keycloak-entra-wiring — a CONFIDENTIALITY measure):
 * the notification carries the run's immutable owning team. Delivery uses only
 * that team's stored conversation reference. A missing team reference fails
 * closed; it never falls back to a default channel that may belong to another
 * team. The independent action-prevention control remains click-time authz.
 */

import { err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../../ports.js";
import type { ReauthorizationNotice, ReviewNotification, RunNotification } from "../../types.js";
import { ADAPTIVE_CARD_CONTENT_TYPE, adaptiveCard, notificationContentOf, notificationSummaryOf } from "../notification-content.js";
import { buildReviewCard } from "./card.js";
import type { ConversationStorePort, BotConnectorPort } from "./ports.js";

/** A proactive message: the notification's summary line above its card. */
const proactiveMessage = (summary: string, card: unknown): unknown => ({
  type: "message",
  text: summary,
  attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, content: card }],
});

/**
 * The proactive review message: the interactive review card, which states the
 * principal the gated step acts as (FR-028), with that principal also as the
 * message text above it, so the approver reads what their approval authorizes.
 */
export const buildReviewMessage = (n: ReviewNotification): unknown =>
  proactiveMessage(notificationSummaryOf(n), buildReviewCard(n));

/** The proactive re-authorization message: the notice as a card, no buttons (the presentation is the initiator's own call). */
export const buildReauthorizationMessage = (n: ReauthorizationNotice): unknown => {
  const { summary, body } = notificationContentOf(n);
  return proactiveMessage(summary, adaptiveCard(body));
};

/** The proactive message for any notification: a review card, or a re-authorization notice. */
export const buildRunMessage = (n: RunNotification): unknown =>
  n.kind === "reauthorization-required" ? buildReauthorizationMessage(n) : buildReviewMessage(n);

export const createBotFrameworkNotifier = (deps: {
  readonly connector: BotConnectorPort;
  readonly conversations: ConversationStorePort;
}): HumanReviewNotifierPort => ({
  async notify(notification): Promise<Result<void, HostError>> {
    // The message build runs in the guarded body of notify: `buildRunMessage`
    // builds either kind of notification, a review card or a re-authorization
    // notice. A review renders its output preview through the TOTAL shared
    // renderer, so a hostile output (null-prototype, throwing toString)
    // resolves to a preview string — but any residual throw from either build
    // still maps to `notification-failed`, naming the failed operation in the
    // hook's log, instead of escaping as a raw rejection.
    let activity: unknown;
    try {
      activity = buildRunMessage(notification);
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
