/**
 * Webhook review notifier (ADR-0060): the zero-setup Teams transport. Posts an
 * Adaptive Card to a Teams Incoming Webhook (Workflows) URL. Incoming webhooks
 * cannot receive button callbacks (only `Action.OpenUrl`), so the card links
 * out to the run's auth-protected review endpoint; approving is the
 * authenticated `POST /runs/<runId>/approve`. In-Teams Approve/Reject buttons
 * are the Bot Framework adapter.
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../ports.js";
import type { RunNotification } from "../types.js";
import { ADAPTIVE_CARD_CONTENT_TYPE, adaptiveCard, notificationContentOf, reviewPath } from "./notification-content.js";

export interface WebhookHttp {
  /** Resolves to the HTTP status; rejects only on a transport-level failure. */
  readonly post: (url: string, jsonBody: string) => Promise<{ readonly status: number }>;
}

interface WebhookNotifierConfig {
  readonly webhookUrl: string;
  /** Base URL of the host, e.g. `https://fugue.example.com`; a review card links to `<approvalBaseUrl>/runs/<runId>/review`, a re-authorization notice to `<approvalBaseUrl>/runs/<runId>`. */
  readonly approvalBaseUrl: string;
}

/** A review links to what is under review, a notice to the run's status. */
const linkOf = (n: RunNotification): { readonly title: string; readonly path: string } =>
  n.kind === "reauthorization-required"
    ? { title: "View run", path: `/runs/${encodeURIComponent(n.runId)}` }
    : { title: "Review", path: reviewPath(n.runId) };

/** The Teams `attachments`-envelope card: the shared notification content plus one `Action.OpenUrl` link. */
export const buildAdaptiveCardPayload = (
  notification: RunNotification,
  approvalBaseUrl: string,
): unknown => {
  const { title, path } = linkOf(notification);
  const link = { type: "Action.OpenUrl", title, url: `${approvalBaseUrl.replace(/\/$/, "")}${path}` };
  return {
    type: "message",
    attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, content: adaptiveCard(notificationContentOf(notification).body, [link]) }],
  };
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
    // Card build inside the try: a hostile output that still throws maps to `notification-failed`.
    let body: string;
    try {
      body = JSON.stringify(buildAdaptiveCardPayload(notification, config.approvalBaseUrl));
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

export const fetchWebhookHttp = (): WebhookHttp => ({
  async post(url, jsonBody) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: jsonBody,
    });
    return { status: res.status };
  },
});
