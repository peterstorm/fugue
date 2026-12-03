// notification-content.test.ts — the one statement of what a run notification
// says (ADR-0060, FR-028, AD-13), and that both transports send exactly it,
// adding only their own controls.

import { describe, it, expect } from "bun:test";
import type { RunNotification } from "../../types.js";
import { describeActingPrincipal } from "../../approval-display.js";
import { notificationContentOf, notificationSummaryOf } from "../notification-content.js";
import { buildAdaptiveCardPayload } from "../webhook-notifier.js";
import { buildRunMessage } from "../bot/notifier.js";
import { reauthorizationNoticeOf, reviewNotificationOf } from "./fixtures/run-notifications.js";

const review = reviewNotificationOf();
const notice = reauthorizationNoticeOf();

type CardMessage = { readonly text?: string; readonly attachments: readonly { readonly content: { readonly body: readonly unknown[] } }[] };

/** The card body a transport sent, and the text above it (the webhook sends none). */
const sentBy = (message: unknown): { readonly text: string | undefined; readonly body: readonly unknown[] } => {
  const { text, attachments } = message as CardMessage;
  return { text, body: attachments[0]?.content.body ?? [] };
};

/** The most output text a card previews before it cuts the rest off. */
const PREVIEW_LIMIT = 4000;
const TRUNCATED = "\n… (truncated)";

/** A card block that previews output: a Monospace TextBlock. */
const isPreview = (block: unknown): block is { readonly fontType: "Monospace"; readonly text: string } =>
  typeof block === "object" && block !== null && "fontType" in block && block.fontType === "Monospace" && "text" in block && typeof block.text === "string";

/** The output preview a review's card body shows: its one Monospace TextBlock. */
const previewOf = (output: unknown): string => {
  const previews = notificationContentOf(reviewNotificationOf({ output })).body.filter(isPreview);
  expect(previews).toHaveLength(1);
  return previews[0]?.text ?? "";
};

describe("notificationContentOf — what a notification says", () => {
  it("FR-028: a review's body states the principal the gated step acts as, and so does its summary", () => {
    const { summary, body } = notificationContentOf(review);
    expect(summary).toBe(describeActingPrincipal(review.executesAs));
    expect(body).toContainEqual({ type: "TextBlock", wrap: true, text: describeActingPrincipal(review.executesAs) });
  });

  it("AD-13: a re-authorization notice's summary names the run and the node it waits at", () => {
    expect(notificationContentOf(notice).summary).toBe("Run run-77 is awaiting re-authorization at node read-sites.");
  });
});

describe("notificationContentOf — the output preview is cut at 4000 characters", () => {
  // A string output's preview is its JSON: the string plus its two quotes.
  const outputRendering = (length: number): string => "x".repeat(length - 2);

  it("an output rendering longer than the limit is cut to its first 4000 characters and marked truncated", () => {
    const output = "y".repeat(10_000);
    const preview = previewOf(output);
    expect(preview.endsWith(TRUNCATED)).toBe(true);
    const shown = preview.slice(0, -TRUNCATED.length);
    expect(shown).toHaveLength(PREVIEW_LIMIT);
    expect(shown).toBe(JSON.stringify(output).slice(0, PREVIEW_LIMIT));
  });

  it("an output rendering of exactly 4000 characters is shown whole, with no marker", () => {
    const output = outputRendering(PREVIEW_LIMIT);
    expect(previewOf(output)).toBe(JSON.stringify(output));
    expect(previewOf(output)).toHaveLength(PREVIEW_LIMIT);
  });

  it("an output rendering one character over the limit loses that character and is marked truncated", () => {
    const output = outputRendering(PREVIEW_LIMIT + 1);
    expect(previewOf(output)).toBe(`${JSON.stringify(output).slice(0, PREVIEW_LIMIT)}${TRUNCATED}`);
  });

  it("both transports send the cut preview, never the oversized output", () => {
    const oversized = reviewNotificationOf({ output: "z".repeat(10_000) });
    const expected = previewOf(oversized.output);
    for (const message of [buildRunMessage(oversized), buildAdaptiveCardPayload(oversized, "https://fugue.example.com")]) {
      expect(sentBy(message).body).toContainEqual({ type: "TextBlock", wrap: true, fontType: "Monospace", text: expected });
      expect(JSON.stringify(message)).not.toContain("z".repeat(PREVIEW_LIMIT + 1));
    }
  });
});

describe("both transports send the shared content, adding only their controls", () => {
  it.each<[string, RunNotification]>([
    ["a review", review],
    ["a re-authorization notice", notice],
  ])("FR-028: for %s, the bot and webhook cards both open with the shared body, and the bot's text is its summary", (_label, n) => {
    const { summary, body } = notificationContentOf(n);
    const bot = sentBy(buildRunMessage(n));
    const webhook = sentBy(buildAdaptiveCardPayload(n, "https://fugue.example.com"));
    expect(bot.body.slice(0, body.length)).toEqual([...body]);
    expect(webhook.body).toEqual([...body]);
    expect(bot.text).toBe(summary);
  });

  it("the bot renders a review's output preview once per message: its summary line never builds the card body", () => {
    let renders = 0;
    const output = { toJSON: () => { renders += 1; return { reply: "Hi" }; } };
    const n = reviewNotificationOf({ output });
    const message = buildRunMessage(n);
    expect(renders).toBe(1);
    expect(sentBy(message).text).toBe(notificationSummaryOf(n));
  });
});
