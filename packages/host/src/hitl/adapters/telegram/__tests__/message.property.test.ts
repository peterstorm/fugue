/** Telegram's text of a notification (ADR-0138): inside the limit, saying what it cut, and marked up only by position. */

import { describe, expect, it, test } from "bun:test";
import * as fc from "fast-check";
import { nonEmptyString } from "@fuguejs/framework";
import type { NodeId, RunId } from "@fuguejs/framework";
import { reauthorizationNoticeOf, reviewNotificationOf, RUN_FAILED_NOTICE } from "../../__tests__/fixtures/run-notifications.js";
import { MESSAGE_CHARS, closedTextOf, notificationTextOf } from "../message.js";
import type { TelegramText } from "../message.js";

const page = (runId: string): string => `https://fugue.example.com/review?run=${runId}`;
const styled = ({ text, entities }: TelegramText, type: string): readonly string[] =>
  entities.filter((entity) => entity.type === type).map(({ offset, length }) => text.slice(offset, offset + length));

/** Text with markup, quotes and characters of two UTF-16 units, some of it long. */
const awkwardArb = fc.oneof(
  fc.string({ unit: "grapheme" }),
  fc.constantFrom("<b>x</b>", "*bold* _it_ `code` [a](http://x)", "&amp;", "```"),
  fc.tuple(fc.constantFrom("x", "😀", "é", "\n"), fc.integer({ min: 1, max: 9000 })).map(([unit, times]) => unit.repeat(times)),
);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("whatever a run says, the message fits, splits no character, and styles only spans inside it", async () => {
  await fc.assert(fc.property(awkwardArb, awkwardArb, fc.boolean(), (output, prompt, withPage) => {
    const review = reviewNotificationOf({ output, prompt: nonEmptyString(`Approve? ${prompt}`) });
    const message = notificationTextOf(review, withPage ? page : undefined);
    expect(message.text.length).toBeLessThanOrEqual(MESSAGE_CHARS);
    expect(LONE_SURROGATE.test(message.text)).toBe(LONE_SURROGATE.test(JSON.stringify(output) + prompt));
    for (const { offset, length } of message.entities) {
      expect(length).toBeGreaterThan(0);
      expect(offset + length).toBeLessThanOrEqual(message.text.length);
    }
  }));
});

test("the DAG's review text is shown whole, or its cut is stated with the true counts and where the rest and whole output are", async () => {
  await fc.assert(fc.property(awkwardArb, fc.boolean(), (text, withPage) => {
    const message = notificationTextOf(reviewNotificationOf({ text }), withPage ? page : undefined);
    expect(message.text.length).toBeLessThanOrEqual(MESSAGE_CHARS);
    expect(LONE_SURROGATE.test(message.text)).toBe(LONE_SURROGATE.test(text));
    for (const { offset, length } of message.entities) expect(offset + length).toBeLessThanOrEqual(message.text.length);
    const [shown = ""] = styled(message, "pre");
    expect(text.startsWith(shown)).toBe(true);
    const where = withPage ? page("run-1") : "GET /runs/run-1/review";
    if (shown.length < text.length) {
      expect(message.text).toContain(`Only the first ${shown.length} of ${text.length} characters of the review text are shown. Read the rest and the whole output before you decide: ${where}`);
    } else {
      expect(message.text).toContain(`This is the review text the DAG chose. The whole output is at ${where}.`);
    }
  }));
});

test("the output is shown whole, or its cut is stated with the true counts and where the rest is", async () => {
  await fc.assert(fc.property(awkwardArb, fc.boolean(), (output, withPage) => {
    const whole = JSON.stringify(output);
    const message = notificationTextOf(reviewNotificationOf({ output }), withPage ? page : undefined);
    const [shown = ""] = styled(message, "pre");
    expect(whole.startsWith(shown)).toBe(true);
    const where = withPage ? page("run-1") : "GET /runs/run-1/review";
    const said = `Only the first ${shown.length} of ${whole.length} characters are shown. Read the rest before you decide: ${where}`;
    expect(message.text.includes(said)).toBe(shown.length < whole.length);
    if (withPage) expect(message.text).toContain(page("run-1"));
  }));
});

describe("notificationTextOf", () => {
  it("says everything a review card says, names as code and markup as the text it is", () => {
    const message = notificationTextOf(reviewNotificationOf({ output: "<b>*hi*</b>" }));
    expect(message.text).toBe([
      "Human review required",
      "DAG lead-desk · node review · run run-1",
      "Approve the reply?",
      "Output under review:",
      '"<b>*hi*</b>"',
      "Acts as agent agent-mail with its own permissions: mail.send.",
      "If nobody decides within 7 days, the run ends.",
    ].join("\n\n"));
    expect(styled(message, "code")).toEqual(["lead-desk", "review", "run-1"]);
    expect(styled(message, "bold")).toEqual(["Human review required", "Output under review:"]);
  });

  it("says a long prompt whole while there is room, and what it cut of the rest when there is none", () => {
    const prompt = nonEmptyString("p".repeat(2_000));
    expect(notificationTextOf(reviewNotificationOf({ prompt })).text).toContain(prompt);
    const crowded = notificationTextOf(reviewNotificationOf({ prompt: nonEmptyString("p".repeat(5_000)), output: "short" }), page);
    expect(crowded.text).not.toContain("p".repeat(601));
    expect(styled(crowded, "pre")).toEqual(['"short"']);
    expect(crowded.text).toContain(`Parts of this message are cut. Read all of it before you decide: ${page("run-1")}`);
  });

  it.each([undefined, page])("fills the message to its last character before it cuts, review page %p", (reviewPage) => {
    const textFor = (length: number) => notificationTextOf(reviewNotificationOf({ output: "x".repeat(length) }), reviewPage).text;
    const room = MESSAGE_CHARS - textFor(0).length;
    expect(textFor(room)).toHaveLength(MESSAGE_CHARS);
    expect(textFor(room)).not.toContain("Only the first");
    for (let over = 1; over <= 300; over += 1) {
      const text = textFor(room + over);
      expect(text.length).toBeWithin(MESSAGE_CHARS - 10, MESSAGE_CHARS + 1);
      expect(text).toContain(` of ${room + over + 2} characters are shown.`);
    }
  });

  it("leaves the output at least a third of the message, however long everything else is", () => {
    const review = reviewNotificationOf({
      output: "x".repeat(9_000),
      prompt: nonEmptyString("p".repeat(9_000)),
      runId: "r".repeat(300) as RunId,
      nodeId: "n".repeat(300) as NodeId,
      executesAs: { kind: "app", agent: "agent-mail" as never, asAgent: Array.from({ length: 200 }, (_, i) => `scope-${i}`) },
    });
    const message = notificationTextOf(review);
    expect(styled(message, "pre")[0]?.length).toBeGreaterThan(MESSAGE_CHARS / 3);
    expect(message.text).toContain("p… (cut)");
    expect(message.text.length).toBeLessThanOrEqual(MESSAGE_CHARS);
  });

  it("renders both notices, neither mentioning a review to decide", () => {
    expect(notificationTextOf(reauthorizationNoticeOf()).text).toContain("header to POST /runs/run-77/delegation.");
    expect(notificationTextOf(RUN_FAILED_NOTICE).text).toContain("Reason: An unexpected error occurred (node-crash)");
  });
});

describe("closedTextOf", () => {
  const gate = { runId: "run-1" as RunId, nodeId: "review" as NodeId };
  it("names the node a run was sent back to as code, not as markup", () => {
    const closed = closedTextOf({ kind: "decided", decision: { ...gate, action: { kind: "reroute", targetNodeId: "draft" as NodeId }, by: "Ada" } });
    expect(closed.text).toContain("Sent back to node draft by Ada.");
    expect(styled(closed, "code")).toEqual(["draft", "run-1", "review"]);
  });

  it("says who decided, or that nobody did, and for which run", () => {
    expect(closedTextOf({ kind: "decided", decision: { ...gate, action: { kind: "reject", reason: "no" }, by: "Ada" } }).text)
      .toBe("Review recorded\n\nRejected by Ada.\n\nrun run-1 · node review");
    expect(closedTextOf({ kind: "expired", gate }).text).toContain("Nobody decided it in time, so the run has ended.");
  });
});
