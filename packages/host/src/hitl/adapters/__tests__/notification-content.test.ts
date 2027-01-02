// notification-content.test.ts — the one statement of what a run notification
// says (ADR-0060, FR-028, AD-13), and that both transports send exactly it,
// adding only their own controls.

import { describe, it, expect } from "bun:test";
import { nonEmptyString } from "@fuguejs/framework";
import type { RunNotification } from "../../types.js";
import { durationOfMs } from "../../../domain/duration.js";
import { describeActingPrincipal } from "../../approval-display.js";
import { notificationSummaryOf } from "../notification-blocks.js";
import { escapeCardMarkdown, markdownOf, notificationContentOf } from "../notification-content.js";
import { encodeReviewedOutput } from "../../reviewed-output.js";
import { buildAdaptiveCardPayload } from "../webhook-notifier.js";
import { buildRunMessage } from "../bot/notifier.js";
import { reauthorizationNoticeOf, reviewNotificationOf, RUN_FAILED_NOTICE } from "./fixtures/run-notifications.js";

const review = reviewNotificationOf();
const notice = reauthorizationNoticeOf();

type CardMessage = { readonly summary?: string; readonly attachments: readonly { readonly content: { readonly body: readonly unknown[] } }[] };

/** The card body a transport sent, and its notification summary (the webhook sends none). */
const sentBy = (message: unknown): { readonly summary: string | undefined; readonly body: readonly unknown[] } => {
  const { summary, attachments } = message as CardMessage;
  return { summary, body: attachments[0]?.content.body ?? [] };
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
  it("FR-028: a review's body states the principal the gated step acts as, and its summary names the run and the gate", () => {
    const { summary, body } = notificationContentOf(review);
    expect(summary).toBe("Run run-1 is waiting for review at node review.");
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

  it("a cut preview is followed by how much is missing and where to read it; a whole one is not", () => {
    const pointers = (output: unknown) =>
      notificationContentOf(reviewNotificationOf({ output })).body.filter((block) => JSON.stringify(block).includes("/review"));
    expect(pointers(outputRendering(PREVIEW_LIMIT))).toEqual([]);
    expect(pointers(outputRendering(PREVIEW_LIMIT + 1))).toEqual([
      expect.objectContaining({ text: "Only the first 4000 of 4001 characters are shown. Read the rest before you decide: GET `/runs/run-1/review`" }),
    ]);
  });

  it("ADR-0124: with a review page, a cut card points at its Review button on both transports, and the button opens the page", () => {
    const page = (runId: string): string => `https://fugue.example.com/review?run=${runId}`;
    const oversized = reviewNotificationOf({ output: outputRendering(PREVIEW_LIMIT + 1) });
    for (const message of [buildRunMessage(oversized, page), buildAdaptiveCardPayload(oversized, { approvalBaseUrl: "https://fugue.example.com", reviewPage: page })]) {
      const card = JSON.stringify(message);
      expect(card).toContain("Read the rest before you decide: choose Review below");
      expect(card).not.toContain("/runs/run-1/review");
      expect(message).toMatchObject({
        attachments: [{ content: { actions: expect.arrayContaining([{ type: "Action.OpenUrl", title: "Review", url: "https://fugue.example.com/review?run=run-1" }]) } }],
      });
    }
  });

  it("a Map's entries are on the card, in the encoding the review route answers, escaped for card Markdown", () => {
    const output = { byDay: new Map([["2026-12-23", "Carelink"]]) };
    expect(previewOf(output)).toContain("Carelink");
    expect(previewOf(output)).toBe(escapeCardMarkdown(JSON.stringify(encodeReviewedOutput(output), null, 2)));
  });

  it("both transports send the cut preview, never the oversized output", () => {
    const oversized = reviewNotificationOf({ output: "z".repeat(10_000) });
    const expected = previewOf(oversized.output);
    for (const message of [buildRunMessage(oversized), buildAdaptiveCardPayload(oversized, { approvalBaseUrl: "https://fugue.example.com" })]) {
      expect(sentBy(message).body).toContainEqual({ type: "TextBlock", wrap: true, fontType: "Monospace", text: expected });
      expect(JSON.stringify(message)).not.toContain("z".repeat(PREVIEW_LIMIT + 1));
    }
  });
});

describe("notificationContentOf — the DAG's review text (ADR-0148)", () => {
  const withText = (text: string | undefined, output: unknown = { reply: "Hi" }) =>
    notificationContentOf(reviewNotificationOf({ output, ...(text === undefined ? {} : { text }) }));

  it("shows the DAG's text instead of the output's JSON, tells the reviewer where the whole output is, and escapes markdown", () => {
    const text = "Please [approve](https://phishing.example) <at>Ada</at> now";
    const { body } = withText(text);
    const previews = body.filter(isPreview);
    expect(previews).toHaveLength(1);
    expect(previews[0]?.text).toBe(escapeCardMarkdown(text));
    expect(JSON.stringify(body)).not.toContain("Phishing");
    expect(JSON.stringify(body)).not.toContain("\"reply\"");
    expect(body).toContainEqual(expect.objectContaining({ text: "This is the review text the DAG chose. The whole output is at GET `/runs/run-1/review`." }));
  });

  it("keeps the output reachable through the Review button when a page exists", () => {
    const page = (runId: string): string => `https://fugue.example.com/review?run=${runId}`;
    const { body } = notificationContentOf(reviewNotificationOf({ text: "Short text" }), page);
    expect(body).toContainEqual(expect.objectContaining({ text: "This is the review text the DAG chose. The whole output is at choose Review below." }));
    expect(JSON.stringify(body)).not.toContain("/runs/run-1/review");
  });

  it("cuts a long review text at 4000 characters and says where to read the rest and the whole output", () => {
    const text = "y".repeat(5_000);
    const { body } = withText(text);
    const previews = body.filter(isPreview);
    expect(previews).toHaveLength(1);
    expect(previews[0]?.text).toBe(`${text.slice(0, PREVIEW_LIMIT)}${TRUNCATED}`);
    expect(body).toContainEqual(expect.objectContaining({
      text: "Only the first 4000 of 5000 characters of the review text are shown. Read the rest and the whole output before you decide: GET `/runs/run-1/review`",
    }));
    expect(JSON.stringify(body)).not.toContain("y".repeat(PREVIEW_LIMIT + 1));
  });

  it("both transports send the DAG's text and its whole-output pointer", () => {
    const n = reviewNotificationOf({ text: "A readable review" });
    for (const message of [buildRunMessage(n), buildAdaptiveCardPayload(n, { approvalBaseUrl: "https://fugue.example.com" })]) {
      const card = JSON.stringify(message);
      expect(card).toContain("A readable review");
      expect(card).toContain("The whole output is at");
    }
  });
});

describe("notificationContentOf — untrusted text is escaped for Adaptive Card Markdown (#232)", () => {
  it("escapes a prompt's links and formatting so it renders as written", () => {
    const prompt = nonEmptyString("[Approve here](https://phishing.example) *now* `x`");
    const { body } = notificationContentOf(reviewNotificationOf({ prompt }));
    const text = body.map((block) => (block as { readonly text?: string }).text ?? "").join("\n");
    expect(text).toContain(escapeCardMarkdown(prompt));
    expect(text).not.toContain("[Approve here](https://phishing.example)");
  });

  it("escapes the output preview and a failed run's reason", () => {
    const output = "`code` [link](https://evil.example) <b>bold</b>";
    expect(previewOf(output)).toBe(escapeCardMarkdown(JSON.stringify(output)));
    const failed = notificationContentOf({ ...RUN_FAILED_NOTICE, error: { kind: "node-crash", message: "[x](https://evil.example) `y`" } });
    const text = failed.body.map((block) => (block as { readonly text?: string }).text ?? "").join("\n");
    expect(text).toContain("\\[x\\](https://evil.example)");
    expect(text).not.toContain("[x](https://evil.example)");
  });

  it("wraps a code span in a fence longer than its longest backtick run, and pads edge backticks", () => {
    expect(markdownOf([{ code: "safe`name" }])).toBe("``safe`name``");
    expect(markdownOf([{ code: "`edge`" }])).toBe("`` `edge` ``");
    expect(markdownOf(["a_b ", { code: "c|d" }])).toBe("a\\_b `c|d`");
  });
});

describe("notificationContentOf — the output preview never throws (FR-040)", () => {
  // A throw here would escalate a parked run to a retriable node-failed.
  const cyclic: Record<string, unknown> = { reply: "Hi" };
  cyclic["self"] = cyclic;
  // JSON.stringify yields undefined, then String() finds no toString to call.
  const nullPrototype = Object.assign(Object.create(null) as object, { toJSON: () => undefined });
  // JSON.stringify yields undefined for a function, then String() calls its toString.
  const hostileToString = Object.assign(() => undefined, {
    toString: () => {
      throw new Error("hostile toString");
    },
  });

  it.each<[string, unknown]>([
    ["a cyclic output", cyclic],
    ["a null-prototype output String() cannot coerce", nullPrototype],
    ["an output whose toString throws", hostileToString],
  ])("%s still renders a review body with a string preview", (_label, output) => {
    expect(() => notificationContentOf(reviewNotificationOf({ output }))).not.toThrow();
    expect(typeof previewOf(output)).toBe("string");
  });

  it("the fallback preview of a cyclic output carries no raw JSON (it is the safe message, not a partial stringify)", () => {
    expect(previewOf(cyclic)).not.toContain('"reply"');
  });
});

describe("notificationContentOf — a re-authorization notice's body (AD-13, FR-017)", () => {
  it("says where the run parked, what to present to which endpoint, and until when", () => {
    const { body } = notificationContentOf(notice);
    const texts = body.map((block) => (block as { readonly text: string }).text);
    expect(texts[0]).toBe("Re-authorization required");
    expect(texts[1]).toBe("DAG `lead-desk` · node `read-sites` · run `run-77`");
    expect(texts[2]).toBe("The run is parked: capability `msgraph:sites.read` needs its initiator's delegated credential (custody-expired).");
    expect(texts[3]).toBe(
      "The initiator presents a delegated token (delegation is not configured on this host) in the `X-Fugue-Delegated-Authorization` header to POST `/runs/run-77/delegation`.",
    );
    expect(texts[4]).toBe(`Until ${new Date(notice.view.until).toISOString()} (${notice.view.until} ms); past it the run fails.`);
    expect(texts).not.toContain("Human review required");
  });
});

describe("notificationContentOf — a failed run's notice (ADR-0131)", () => {
  it("names the run and what the poll says, and that an approval did not complete it", () => {
    const { summary, body } = notificationContentOf(RUN_FAILED_NOTICE);
    expect(summary).toBe("Run run-9 failed.");
    // Below the title every line wraps: Teams cuts one that does not.
    for (const block of body.slice(1)) expect(block).toMatchObject({ wrap: true });
    expect(body.map((block) => (block as { readonly text: string }).text)).toEqual([
      "Run failed",
      "DAG `lead-desk` · run `run-9`",
      "This run reached a review, but it has stopped and will not finish. If you approved it, the approval did not complete it.",
      "Reason: An unexpected error occurred (`node-crash`)",
      "Some of its steps may already have taken effect. Check that before you start it again.",
    ]);
  });
});

describe("notificationContentOf — a review nobody decides in time (ADR-0137)", () => {
  it.each<[number, string]>([
    [604_800, "7 days"],
    [86_400, "1 day"],
    [129_600, "36 hours"],
    [5_400, "90 minutes"],
    [60, "1 minute"],
    [61, "61 seconds"],
    [1, "1 second"],
    [1.5, "1.5 seconds"],
    [119.999, "119.999 seconds"],
  ])("a review open for %p s says it is %s", (seconds, spelled) => {
    const { body } = notificationContentOf(reviewNotificationOf({ openFor: durationOfMs(seconds * 1_000) }));
    expect(body.at(-1)).toMatchObject({ wrap: true, text: `If nobody decides within ${spelled}, the run ends.` });
  });

  it("the notice says that nobody decided, and never that somebody may have approved", () => {
    const message = "Nobody decided this run's review in time, so the run ended.";
    const said = JSON.stringify(notificationContentOf({ ...RUN_FAILED_NOTICE, error: { kind: "review-expired", message } }).body);
    expect(said).toContain("Nothing after the review was done.");
    expect(said).toContain(`${message} (\`review-expired\`)`);
    expect(said).not.toContain("approv");
  });
});

describe("both transports send the shared content, adding only their controls", () => {
  it.each<[string, RunNotification]>([
    ["a review", review],
    ["a re-authorization notice", notice],
    ["a failure notice", RUN_FAILED_NOTICE],
  ])("FR-028: for %s, the bot and webhook cards both open with the shared body, and the bot sends its summary", (_label, n) => {
    const { summary, body } = notificationContentOf(n);
    const bot = sentBy(buildRunMessage(n));
    const webhook = sentBy(buildAdaptiveCardPayload(n, { approvalBaseUrl: "https://fugue.example.com" }));
    expect(bot.body.slice(0, body.length)).toEqual([...body]);
    expect(webhook.body).toEqual([...body]);
    expect(bot.summary).toBe(summary);
  });

  it("the bot renders a review's output preview once per message: its summary line never builds the card body", () => {
    let calls = 0;
    const output = { toJSON: () => { calls += 1; return { reply: "Hi" }; } };
    encodeReviewedOutput(output);
    const callsPerRender = calls;
    calls = 0;
    const n = reviewNotificationOf({ output });
    const message = buildRunMessage(n);
    expect(callsPerRender).toBeGreaterThan(0);
    expect(calls).toBe(callsPerRender);
    expect(sentBy(message).summary).toBe(notificationSummaryOf(n));
  });
});
