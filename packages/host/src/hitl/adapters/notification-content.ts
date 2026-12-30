/**
 * A run notification as an Adaptive Card, for both Teams transports: the shared
 * blocks (`notification-blocks.ts`) as card elements. A transport only wraps
 * them in its own envelope and interaction controls. Pure.
 */

import { match } from "ts-pattern";
import type { ReviewNotification, RunNotification } from "../types.js";
import { notificationBlocksOf, notificationSummaryOf, reviewPath } from "./notification-blocks.js";
import type { NotificationBlock, ReviewPageLink, Span } from "./notification-blocks.js";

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

const PREVIEW_CHARS = 4000;

/** A card's Review link: to the review page, or to the review route when the host serves no page. */
export const openReviewAction = (url: string): unknown => ({ type: "Action.OpenUrl", title: "Review", url });

/** The output's preview and, when it is cut, where to read the rest before deciding. */
const outputElements = (
  { runId, whole }: Extract<NotificationBlock, { readonly kind: "output" }>,
  page: ReviewPageLink | undefined,
): readonly unknown[] => {
  const rest = page === undefined ? `GET \`${reviewPath(runId)}\`` : "choose Review below";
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

/** A line as a card's Markdown. */
export const markdownOf = (spans: readonly Span[]): string => spans.map((span) => (typeof span === "string" ? span : `\`${span.code}\``)).join("");

const elementsOf = (block: NotificationBlock, page: ReviewPageLink | undefined): readonly unknown[] =>
  match(block)
    .returnType<readonly unknown[]>()
    .with({ kind: "title" }, ({ text, tone }) => [
      { type: "TextBlock", size: "Large", weight: "Bolder", ...(tone === "attention" ? { color: "Attention" } : {}), text },
    ])
    .with({ kind: "label" }, ({ text }) => [{ type: "TextBlock", weight: "Bolder", text }])
    .with({ kind: "line" }, ({ spans, weight }) => [
      { type: "TextBlock", ...(weight === "subtle" ? { isSubtle: true } : {}), wrap: true, text: markdownOf(spans) },
    ])
    .with({ kind: "output" }, (output) => outputElements(output, page))
    .exhaustive();

const cardBodyOf = (n: RunNotification, page?: ReviewPageLink): readonly unknown[] =>
  notificationBlocksOf(n).flatMap((block) => elementsOf(block, page));

export const reviewCardBody = (n: ReviewNotification, page?: ReviewPageLink): readonly unknown[] => cardBodyOf(n, page);

/** A one-line summary for a transport's notification, and the card body. */
export type NotificationContent = { readonly summary: string; readonly body: readonly unknown[] };

export const notificationContentOf = (n: RunNotification, page?: ReviewPageLink): NotificationContent => ({
  summary: notificationSummaryOf(n),
  body: cardBodyOf(n, page),
});
