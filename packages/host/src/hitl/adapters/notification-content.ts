/**
 * A run notification as an Adaptive Card, for both Teams transports: the shared
 * blocks (`notification-blocks.ts`) as card elements. A transport only wraps
 * them in its own envelope and interaction controls. Pure.
 */

import { HUMAN_REVIEW_TEXT_LIMIT } from "@fuguejs/framework";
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

const PREVIEW_CHARS = HUMAN_REVIEW_TEXT_LIMIT;

/** Adaptive Card Markdown syntax characters. Untrusted text is escaped so it renders as written, never as links or formatting (#232). */
const CARD_MARKDOWN_SPECIAL = /[\\`*_~\[\]<>#|]/g;

/** A card's Review link: to the review page, or to the review route when the host serves no page. */
export const openReviewAction = (url: string): unknown => ({ type: "Action.OpenUrl", title: "Review", url });

export const escapeCardMarkdown = (text: string): string => text.replace(CARD_MARKDOWN_SPECIAL, "\\$&");

/** A code span whose fence cannot be closed by a backtick inside `code` (CommonMark code spans ignore backslash escapes). */
const codeSpanOf = (code: string): string => {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = code.startsWith("`") || code.endsWith("`") || (code.startsWith(" ") && code.endsWith(" ")) ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
};

/** The review text's (or output's) preview, how much is cut, and where the whole output is before deciding. */
const outputElements = (
  { runId, whole, text }: Extract<NotificationBlock, { readonly kind: "output" }>,
  page: ReviewPageLink | undefined,
): readonly unknown[] => {
  const rest = page === undefined ? `GET ${codeSpanOf(reviewPath(runId))}` : "choose Review below";
  const source = text ?? whole;
  const preview = (value: string): unknown => ({ type: "TextBlock", wrap: true, fontType: "Monospace", text: escapeCardMarkdown(value) });
  const cut = source.length > PREVIEW_CHARS;
  const cutNote = (what: string): string =>
    `Only the first ${PREVIEW_CHARS} of ${source.length} characters${what} are shown. Read the rest${text === undefined ? "" : " and the whole output"} before you decide: ${rest}`;
  const notes: unknown[] = [];
  if (cut) {
    notes.push({
      type: "TextBlock",
      wrap: true,
      weight: "Bolder",
      color: "Warning",
      text: cutNote(text === undefined ? "" : " of the review text"),
    });
  } else if (text !== undefined) {
    notes.push({ type: "TextBlock", wrap: true, isSubtle: true, text: `This is the review text the DAG chose. The whole output is at ${rest}.` });
  }
  const shown = cut ? `${source.slice(0, PREVIEW_CHARS)}\n… (truncated)` : source;
  return [preview(shown), ...notes];
};

/** A line as a card's Markdown. */
export const markdownOf = (spans: readonly Span[]): string => spans.map((span) => (typeof span === "string" ? escapeCardMarkdown(span) : codeSpanOf(span.code))).join("");

const elementsOf = (block: NotificationBlock, page: ReviewPageLink | undefined): readonly unknown[] =>
  match(block)
    .returnType<readonly unknown[]>()
    .with({ kind: "title" }, ({ text, tone }) => [
      { type: "TextBlock", size: "Large", weight: "Bolder", ...(tone === "attention" ? { color: "Attention" } : {}), text: escapeCardMarkdown(text) },
    ])
    .with({ kind: "label" }, ({ text }) => [{ type: "TextBlock", weight: "Bolder", text: escapeCardMarkdown(text) }])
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
