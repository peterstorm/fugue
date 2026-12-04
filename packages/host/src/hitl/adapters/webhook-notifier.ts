/**
 * Webhook review notifier (ADR-0060) — the smoke-test Teams transport.
 *
 * Posts an Adaptive Card to a Teams Incoming Webhook (Workflows) URL. Incoming
 * webhooks CANNOT receive interactive button callbacks — a card posted this way
 * only supports `Action.OpenUrl` — so the card deep-links OUT to the run's status
 * endpoint (`<approvalBaseUrl>/runs/<runId>`), which returns auth-protected JSON
 * (there is no rendered approval page). Actually approving over this transport is
 * the authenticated `POST /runs/<runId>/approve` call — the deep-link only points
 * the reviewer at the run. This is deliberately the low-ceremony transport that
 * proves the whole loop end-to-end with zero Azure setup; the in-Teams
 * Approve/Reject button UX is the Bot Framework adapter (a later, additive layer
 * — the engine is identical).
 *
 * The HTTP transport is INJECTED so the card body + target URL are unit-testable
 * with no network. `buildAdaptiveCardPayload` is pure and exported for the same
 * reason.
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { HumanReviewNotifierPort } from "../ports.js";
import type { RunNotification } from "../types.js";
import { ADAPTIVE_CARD_CONTENT_TYPE, adaptiveCard, notificationContentOf } from "./notification-content.js";

/** A minimal JSON POST transport — injected so the notifier is fakeable. */
export interface WebhookHttp {
  /** POST a JSON body to `url`. Resolves to the HTTP status; rejects only on a transport-level failure. */
  readonly post: (url: string, jsonBody: string) => Promise<{ readonly status: number }>;
}

interface WebhookNotifierConfig {
  /** Teams Incoming Webhook (Workflows) URL the card is POSTed to. */
  readonly webhookUrl: string;
  /**
   * Base URL of the host, e.g. `https://fugue.example.com`. The card's "Review"
   * button deep-links to the run's status endpoint `<approvalBaseUrl>/runs/<runId>`
   * (auth-protected JSON); approval itself is `POST <approvalBaseUrl>/runs/<runId>/approve`.
   */
  readonly approvalBaseUrl: string;
}

/** The approval deep-link a reviewer follows from the card. */
export const approvalUrl = (approvalBaseUrl: string, runId: string): string =>
  `${approvalBaseUrl.replace(/\/$/, "")}/runs/${encodeURIComponent(runId)}`;

/**
 * The title of the card's one link out: a review links to the run to review
 * it; a re-authorization notice links to the same run status, where the
 * initiator reads the open window (the presentation itself is their POST).
 */
const linkTitleOf = (notification: RunNotification): string =>
  notification.kind === "reauthorization-required" ? "View run" : "Review";

/**
 * Build the Teams `attachments`-envelope Adaptive Card for a parked review, or
 * for a run's re-authorization notice (AD-13): the shared notification content
 * (which states the principal a gated step acts as, FR-028, or what to
 * present, where and until when) with the single `Action.OpenUrl` deep-link.
 * PURE and exported so a test asserts the card without any network.
 */
export const buildAdaptiveCardPayload = (
  notification: RunNotification,
  approvalBaseUrl: string,
): unknown => {
  const link = { type: "Action.OpenUrl", title: linkTitleOf(notification), url: approvalUrl(approvalBaseUrl, notification.runId) };
  return {
    type: "message",
    attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, content: adaptiveCard(notificationContentOf(notification).body, [link]) }],
  };
};

/**
 * Construct the webhook notifier. `notify` POSTs the card; a non-2xx status is
 * surfaced as a `notification-failed` (HTTP 502) on the Result channel, and a
 * transport rejection is mapped the same way rather than thrown. The review hook
 * logs the failure and retries; a review whose card is never delivered does not
 * park, and the run fails when the node's retries run out (ADR-0060,
 * durable-delivery amendment).
 */
export const createWebhookNotifier = (
  config: WebhookNotifierConfig,
  http: WebhookHttp,
): HumanReviewNotifierPort => ({
  async notify(notification): Promise<Result<void, HostError>> {
    // The whole card build runs INSIDE the try so any residual throw (a
    // hostile output that defeats both JSON.stringify and the total fallback)
    // maps to `notification-failed`, naming the failed operation in the hook's
    // log, instead of escaping as a raw rejection.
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

/** Production `WebhookHttp` over `fetch`. */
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
