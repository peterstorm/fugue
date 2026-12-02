/**
 * Bot Framework review notifier (ADR-0060) — posts the interactive review card
 * proactively into the Teams conversation the bot was added to, and a run's
 * re-authorization notice (AD-13) the same way, as a card without buttons. Implements the
 * same `HumanReviewNotifierPort` as the webhook transport, so the engine is
 * unchanged; only delivery + the in-Teams Approve/Reject buttons differ.
 *
 * A notification before the bot has been added anywhere (no stored conversation
 * reference) surfaces `notification-failed` — the review hook treats that as
 * non-fatal (the run stays parked) and logs it.
 *
 * Per-team routing (FR-041, keycloak-entra-wiring — a CONFIDENTIALITY measure):
 * the notification carries the run's immutable owning team. Delivery uses only
 * that team's stored conversation reference. A missing team reference fails
 * closed; it never falls back to a default channel that may belong to another
 * team. The independent action-prevention control remains click-time authz.
 */

import { err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { DelegatedAudienceAnswer } from "../../../domain/delegated-custody-contract.js";
import type { HostError } from "../../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../../ports.js";
import type { ReauthorizationNotice, ReviewNotification, RunNotification } from "../../types.js";
import { describeActingPrincipal } from "../../decision.js";
import { buildReviewCard } from "./card.js";
import type { ConversationStorePort, BotConnectorPort } from "./ports.js";

/**
 * The proactive review message: the interactive review card, with the
 * principal the gated step acts as stated in the message text above it
 * (FR-028), so the approver reads what their approval authorizes.
 */
export const buildReviewMessage = (n: ReviewNotification): unknown => ({
  type: "message",
  text: describeActingPrincipal(n.executesAs),
  attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: buildReviewCard(n) }],
});

/** Whom the initiator's delegated token must be issued to, or why the host names no audience. */
const describeAudience = (answer: DelegatedAudienceAnswer): string =>
  match(answer)
    .with({ kind: "audience" }, ({ audience }) => `a delegated token issued to \`${audience}\``)
    .with({ kind: "delegation-unconfigured" }, () => "a delegated token (delegation is not configured on this host)")
    .with({ kind: "agent-unmapped" }, ({ agentClientId }) => `a delegated token (agent \`${agentClientId}\` has no delegated audience)`)
    .exhaustive();

/**
 * The re-authorization notice's content (AD-13, FR-017), shared by both
 * transports: the run, the node and capability it parked at and why, what to
 * present (audience and header) where (the endpoint), and until when, as an
 * ISO instant and epoch milliseconds. It names no credential.
 */
export const reauthorizationNoticeBody = (n: ReauthorizationNotice): readonly unknown[] => {
  const { status, view } = n;
  return [
    { type: "TextBlock", size: "Large", weight: "Bolder", text: "Re-authorization required" },
    { type: "TextBlock", isSubtle: true, wrap: true, text: `DAG \`${n.dagId}\` · node \`${status.nodeId}\` · run \`${n.runId}\`` },
    {
      type: "TextBlock",
      wrap: true,
      text: `The run is parked: capability \`${status.capability}\` needs its initiator's delegated credential (${status.reason}).`,
    },
    {
      type: "TextBlock",
      wrap: true,
      text: `The initiator presents ${describeAudience(view.audience)} in the \`${view.header}\` header to POST \`${view.endpoint}\`.`,
    },
    { type: "TextBlock", wrap: true, text: `Until ${new Date(view.until).toISOString()} (${view.until} ms); past it the run fails.` },
  ];
};

/** The proactive re-authorization message: the notice as a card, no buttons (the presentation is the initiator's own call). */
export const buildReauthorizationMessage = (n: ReauthorizationNotice): unknown => ({
  type: "message",
  text: `Run ${n.runId} is awaiting re-authorization at node ${n.status.nodeId}.`,
  attachments: [
    {
      contentType: "application/vnd.microsoft.card.adaptive",
      content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body: reauthorizationNoticeBody(n),
      },
    },
  ],
});

/** The proactive message for any notification: a review card, or a re-authorization notice. */
export const buildRunMessage = (n: RunNotification): unknown =>
  n.kind === "reauthorization-required" ? buildReauthorizationMessage(n) : buildReviewMessage(n);

export const createBotFrameworkNotifier = (deps: {
  readonly connector: BotConnectorPort;
  readonly conversations: ConversationStorePort;
}): HumanReviewNotifierPort => ({
  async notify(notification): Promise<Result<void, HostError>> {
    // The card build runs in the guarded body of notify: `buildReviewMessage`
    // renders the output preview through the TOTAL shared renderer, so a
    // hostile output (null-prototype, throwing toString) resolves to a preview
    // string — but any residual throw still maps to `notification-failed`
    // instead of escaping as a raw rejection (which the review hook would
    // escalate to a retriable node-failed on a PARKED run).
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
