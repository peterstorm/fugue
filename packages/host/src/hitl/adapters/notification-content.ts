/**
 * The content of a run notification (ADR-0060), shared by every transport so
 * none can drop part of it. A transport only wraps it in its own envelope and
 * interaction controls. Pure.
 */

import { safeErrorMessage } from "@fuguejs/framework";
import type { RunId } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { DelegatedAudienceAnswer } from "../../domain/delegated-custody-contract.js";
import type { DurationMs } from "../../domain/primitives.js";
import { describeActingPrincipal } from "../approval-display.js";
import { encodeReviewedOutput } from "../reviewed-output.js";
import type { ReauthorizationNotice, ReviewNotification, RunFailedNotice, RunNotification } from "../types.js";

export const ADAPTIVE_CARD_CONTENT_TYPE = "application/vnd.microsoft.card.adaptive";

export const adaptiveCard = (body: readonly unknown[], actions?: readonly unknown[]): unknown => ({
  $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
  type: "AdaptiveCard",
  version: "1.4",
  body,
  ...(actions !== undefined ? { actions } : {}),
});

/** A Bot Framework message that is one card. */
export const cardMessage = (card: unknown): { readonly type: "message"; readonly attachments: readonly unknown[] } => ({
  type: "message",
  attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, content: card }],
});

/**
 * Total rendering of the output under review. `JSON.stringify` throws on cyclic
 * values and `String(output)` can throw again on a null-prototype object or a
 * hostile `toString`; a throw here would escalate a parked run to a retriable
 * node-failed, so the fallback is the never-throwing `safeErrorMessage` (FR-040).
 */
const renderedOutput = (output: unknown): string => {
  try {
    return JSON.stringify(encodeReviewedOutput(output), null, 2);
  } catch { // unread-failure: the output itself is shown instead
    return safeErrorMessage(output);
  }
};

const PREVIEW_CHARS = 4000;

const UNITS = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
] as const;

/** In the largest unit that says it exactly, so 90 minutes is never "1 hour"; else in whole seconds. */
const spelledDuration = (duration: DurationMs): string => {
  const [unit, ms] = UNITS.find(([, size]) => duration % size === 0) ?? ["second", 1000];
  const count = Math.floor(duration / ms);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

/** Where a card sends a reviewer who signs in there (ADR-0124); absent when the host serves no review page. */
export type ReviewPageLink = (runId: RunId) => string;

export const reviewPath = (runId: RunId): string => `/runs/${encodeURIComponent(runId)}/review`;

/** A card's Review link: to the review page, or to the review route when the host serves no page. */
export const openReviewAction = (url: string): unknown => ({ type: "Action.OpenUrl", title: "Review", url });

/** The output's preview and, when it is cut, where to read the rest before deciding. */
const outputBlocks = (n: ReviewNotification, page: ReviewPageLink | undefined): readonly unknown[] => {
  const whole = renderedOutput(n.output);
  const rest = page === undefined ? `GET \`${reviewPath(n.runId)}\`` : "choose Review below";
  const preview = (text: string): unknown => ({ type: "TextBlock", wrap: true, fontType: "Monospace", text });
  return whole.length <= PREVIEW_CHARS
    ? [preview(whole)]
    : [
        preview(`${whole.slice(0, PREVIEW_CHARS)}\n… (truncated)`),
        {
          type: "TextBlock",
          wrap: true,
          weight: "Bolder",
          color: "Warning",
          text: `Only the first ${PREVIEW_CHARS} of ${whole.length} characters are shown. Read the rest before you decide: ${rest}`,
        },
      ];
};

/** A review card body: gate, prompt, output under review, and the principal the gated step acts as (FR-028). */
export const reviewCardBody = (n: ReviewNotification, page?: ReviewPageLink): readonly unknown[] => [
  { type: "TextBlock", size: "Large", weight: "Bolder", text: "Human review required" },
  {
    type: "TextBlock",
    isSubtle: true,
    wrap: true,
    text: `DAG \`${n.dagId}\` · node \`${n.nodeId}\` · run \`${n.runId}\``,
  },
  { type: "TextBlock", wrap: true, text: n.prompt },
  { type: "TextBlock", weight: "Bolder", text: "Output under review:" },
  ...outputBlocks(n, page),
  { type: "TextBlock", wrap: true, text: describeActingPrincipal(n.executesAs) },
  { type: "TextBlock", isSubtle: true, wrap: true, text: `If nobody decides within ${spelledDuration(n.openFor)}, the run ends.` },
];

const describeAudience = (answer: DelegatedAudienceAnswer): string =>
  match(answer)
    .with({ kind: "audience" }, ({ audience }) => `a delegated token issued to \`${audience}\``)
    .with({ kind: "delegation-unconfigured" }, () => "a delegated token (delegation is not configured on this host)")
    .with({ kind: "agent-unmapped" }, ({ agentClientId }) => `a delegated token (agent \`${agentClientId}\` has no delegated audience)`)
    .exhaustive();

/** The re-authorization notice body (AD-13, FR-017): where the run parked, what to present where, and until when. It names no credential. */
const reauthorizationNoticeBody = (n: ReauthorizationNotice): readonly unknown[] => {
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

/** What became of the run, for a reader who may or may not have approved it. */
const failureSummaryOf = ({ kind }: RunFailedNotice["error"]): string =>
  kind === "review-expired"
    ? "Nobody decided this run's review while it was open, so the run has ended. Nothing after the review was done. Start it again if it is still wanted."
    : "This run reached a review, but it has stopped and will not finish. If you approved it, the approval did not complete it.";

/** The failed run's notice body (ADR-0131), true for every reader: not everyone in the channel approved the run, and its card may never have arrived. */
const runFailedNoticeBody = (n: RunFailedNotice): readonly unknown[] => [
  { type: "TextBlock", size: "Large", weight: "Bolder", color: "Attention", text: "Run failed" },
  { type: "TextBlock", isSubtle: true, wrap: true, text: `DAG \`${n.dagId}\` · run \`${n.runId}\`` },
  { type: "TextBlock", wrap: true, text: failureSummaryOf(n.error) },
  { type: "TextBlock", wrap: true, text: `Reason: ${n.error.message} (\`${n.error.kind}\`)` },
  { type: "TextBlock", wrap: true, text: "Some of its steps may already have taken effect. Check that before you start it again." },
];

/** A one-line summary for a transport's notification, and the card body. */
export type NotificationContent = { readonly summary: string; readonly body: readonly unknown[] };

/** The summary alone, for a transport that builds its own card (the bot's review card). */
export const notificationSummaryOf = (n: RunNotification): string =>
  match(n)
    .with({ kind: "review" }, ({ runId, nodeId }) => `Run ${runId} is waiting for review at node ${nodeId}.`)
    .with({ kind: "reauthorization-required" }, ({ runId, status }) => `Run ${runId} is awaiting re-authorization at node ${status.nodeId}.`)
    .with({ kind: "run-failed" }, ({ runId }) => `Run ${runId} failed.`)
    .exhaustive();

export const notificationContentOf = (n: RunNotification, page?: ReviewPageLink): NotificationContent => ({
  summary: notificationSummaryOf(n),
  body: match(n)
    .with({ kind: "review" }, (review) => reviewCardBody(review, page))
    .with({ kind: "reauthorization-required" }, reauthorizationNoticeBody)
    .with({ kind: "run-failed" }, runFailedNoticeBody)
    .exhaustive(),
});
