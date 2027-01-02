/**
 * Webhook review notifier (ADR-0060): the zero-setup Teams transport. Posts an
 * Adaptive Card to a Teams Incoming Webhook (Workflows) URL. Incoming webhooks
 * cannot receive button callbacks (only `Action.OpenUrl`), so the card links
 * out: to the review page when the host serves one (ADR-0124), else to the run's
 * auth-protected review endpoint. Without the page, approving is the
 * authenticated `POST /runs/<runId>/approve`. In-Teams Approve/Reject buttons
 * are the Bot Framework adapter.
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { Team } from "../../domain/auth.js";
import type { HostError } from "../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../ports.js";
import type { RunNotification } from "../types.js";
import { reviewPath } from "./notification-blocks.js";
import type { ReviewPageLink } from "./notification-blocks.js";
import { adaptiveCard, cardMessage, notificationContentOf, openReviewAction } from "./notification-content.js";

export interface WebhookHttp {
  /** Resolves to the HTTP status; rejects only on a transport-level failure. */
  readonly post: (url: string, jsonBody: string) => Promise<{ readonly status: number }>;
}

interface WebhookNotifierConfig {
  readonly webhookUrl: string;
  /** The one owning team this channel belongs to; another team's cards are refused before they are built or posted (#232). */
  readonly team: Team;
  /** Base URL of the host, e.g. `https://fugue.example.com`; a review card links to `<approvalBaseUrl>/runs/<runId>/review`, a notice to `<approvalBaseUrl>/runs/<runId>`. */
  readonly approvalBaseUrl: string;
  /** When present, a review card links there instead. */
  readonly reviewPage?: ReviewPageLink | undefined;
}

/** The Teams `attachments`-envelope card: the shared notification content plus one link, to what is under review or to the run a notice is about. */
export const buildAdaptiveCardPayload = (
  notification: RunNotification,
  { approvalBaseUrl, reviewPage }: Pick<WebhookNotifierConfig, "approvalBaseUrl" | "reviewPage">,
): unknown => {
  const base = approvalBaseUrl.replace(/\/$/, "");
  const link = match(notification)
    .with({ kind: "review" }, ({ runId }) => openReviewAction(reviewPage?.(runId) ?? `${base}${reviewPath(runId)}`))
    .with({ kind: "reauthorization-required" }, { kind: "run-failed" }, ({ runId }) => ({
      type: "Action.OpenUrl",
      title: "View run",
      url: `${base}/runs/${encodeURIComponent(runId)}`,
    }))
    .exhaustive();
  return cardMessage(adaptiveCard(notificationContentOf(notification, reviewPage).body, [link]));
};

/**
 * A non-2xx status or a transport rejection is a `notification-failed`, never a
 * throw. The review hook retries; a review whose card is never delivered does
 * not park (ADR-0060, durable-delivery amendment).
 */
export const createWebhookNotifier = (
  config: WebhookNotifierConfig,
  http: WebhookHttp,
): HumanReviewNotifierPort => ({
  async notify(notification): Promise<Result<void, HostError>> {
    // Fail closed: one Incoming Webhook reaches one channel, never another team's (#232).
    if (notification.ownerTeam !== config.team) {
      return err({
        kind: "notification-failed",
        operation: `Teams webhook: owning team '${notification.ownerTeam}' is not the team this webhook belongs to`,
      });
    }
    // Card build inside the try: a hostile output that still throws maps to `notification-failed`.
    let body: string;
    try {
      body = JSON.stringify(buildAdaptiveCardPayload(notification, config));
    } catch (e) {
      return err({
        kind: "notification-failed",
        operation: `Teams webhook card build: ${safeErrorMessage(e)}`,
      });
    }
    let res: { status: number };
    try {
      res = await http.post(config.webhookUrl, body);
    } catch (e) {
      return err({
        kind: "notification-failed",
        operation: `Teams webhook POST: ${safeErrorMessage(e)}`,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      return err({ kind: "notification-failed", operation: `Teams webhook POST returned HTTP ${res.status}` });
    }
    return ok(undefined);
  },
});

const DEFAULT_WEBHOOK_TIMEOUT_MS = 30_000;

export const fetchWebhookHttp = (): WebhookHttp => ({
  async post(url, jsonBody) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: jsonBody,
      signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
      redirect: "error",
    });
    return { status: res.status };
  },
});
