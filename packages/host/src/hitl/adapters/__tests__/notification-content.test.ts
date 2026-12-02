// notification-content.test.ts — the one statement of what a run notification
// says (ADR-0060, FR-028, AD-13), and that both transports send exactly it,
// adding only their own controls.

import { describe, it, expect } from "bun:test";
import { nonEmptyString } from "@fuguejs/framework";
import type { DagId, NodeId, RunId } from "@fuguejs/framework";
import { markTeam } from "../../../domain/auth.js";
import type { AgentClientId } from "../../../domain/auth.js";
import { epochMsOf } from "../../../domain/duration.js";
import type { ReauthorizationNotice, ReviewNotification, RunNotification } from "../../types.js";
import { describeActingPrincipal } from "../../decision.js";
import { notificationContentOf } from "../notification-content.js";
import { buildAdaptiveCardPayload } from "../webhook-notifier.js";
import { buildRunMessage } from "../bot/notifier.js";

const review: ReviewNotification = {
  kind: "review",
  runId: "run-1" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  nodeId: "review" as NodeId,
  prompt: nonEmptyString("Approve the reply?"),
  output: { reply: "Hi" },
  executesAs: { kind: "app", agent: "agent-mail" as AgentClientId, asAgent: ["mail.send"] },
};

const notice: ReauthorizationNotice = {
  kind: "reauthorization-required",
  runId: "run-77" as RunId,
  dagId: "lead-desk" as DagId,
  ownerTeam: markTeam("sales"),
  status: { kind: "awaiting-reauthorization", nodeId: "read-sites" as NodeId, capability: "msgraph:sites.read", reason: "custody-expired" },
  view: { until: epochMsOf(1_950_003_600_000), window: "open", audience: { kind: "delegation-unconfigured" }, header: "X-Fugue-Delegated-Authorization", endpoint: "/runs/run-77/delegation" },
};

type CardMessage = { readonly text?: string; readonly attachments: readonly { readonly content: { readonly body: readonly unknown[] } }[] };

/** The card body a transport sent, and the text above it (the webhook sends none). */
const sentBy = (message: unknown): { readonly text: string | undefined; readonly body: readonly unknown[] } => {
  const { text, attachments } = message as CardMessage;
  return { text, body: attachments[0]?.content.body ?? [] };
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
});
