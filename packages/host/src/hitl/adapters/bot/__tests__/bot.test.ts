// bot.test.ts — Bot Framework in-Teams review transport (ADR-0060):
// pure card builder, proactive notifier, and the inbound activity handler
// (approve/reject buttons, bot-added capture, auth). The handler runs over the
// production run service (fixtures/approval-service.ts); only the edges are fakes.

import * as fc from "fast-check";
import { describe, it, expect } from "bun:test";
import { nonEmptyString, ok, err } from "@fuguejs/framework";
import type { DagId, NodeId, Result } from "@fuguejs/framework";
import { parseActedBy, parseTeamsActivityId } from "../../../types.js";
import type { DecidedGate } from "../../../ports.js";
import { unwrap } from "../../../__tests__/fixtures/identity-generators.js";
import { parseEntraObjectId } from "../../../../domain/entra-guid.js";
import { epochMsOf } from "../../../../domain/duration.js";
import type { RunMetadata } from "../../../types.js";
import { approvalServiceOver, suspendedRecord } from "../../../__tests__/fixtures/approval-service.js";
import type { ApprovalService } from "../../../__tests__/fixtures/approval-service.js";
import { listedApprovers, parseApproverTeams } from "../../../identity.js";
import type { ApproverTeamMap } from "../../../identity.js";
import type { FindTeamsApprover } from "../../../ports.js";
import type { LogPort } from "../../../../ports.js";
import { buildDecidedCard, buildReviewCard, REVIEW_VERB } from "../card.js";
import type { ReviewGate, ShownDecision } from "../../review-outcome.js";
import { buildNoticeMessage, buildReviewMessage, createBotFrameworkNotifier } from "../notifier.js";
import { createInMemoryConversationStore, createRedisConversationStore } from "../conversation-store.js";
import type { BotConnectorPort, ConversationStorePort, VerifyBotToken } from "../ports.js";
import { handleBotActivity } from "../messages-handler.js";
import type { BotResponse } from "../messages-handler.js";
import { isTrustedBotServiceUrl } from "../trusted-host.js";
import { markTeam } from "../../../../domain/auth.js";
import { createMemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import type { HostError } from "../../../../domain/host-error.js";
import { postedMessage, recordingEdits, reviewCardsOver, tenantOf, warningLogger } from "./fixtures/review-cards.js";
import { REAUTHORIZATION_UNTIL, reauthorizationNoticeOf, reviewNotificationOf, RUN_FAILED_NOTICE } from "../../__tests__/fixtures/run-notifications.js";

const TENANT = tenantOf("tenant-a");
const OTHER_TENANT = tenantOf("tenant-b");

/** A trusted Teams channel serviceUrl (matches the Bot Framework allowlist). */
const TRUSTED_SERVICE_URL = "https://smba.trafficmanager.net/amer/";

const notification = reviewNotificationOf();

// ── card ─────────────────────────────────────────────────────────────────────

describe("bot card", () => {
  it("builds an Adaptive Card with verb-tagged Approve/Reject Execute actions and a reason input", () => {
    const card = buildReviewCard(notification) as {
      body: { type: string; id?: string }[];
      actions: { type: string; title: string; verb: string; data: Record<string, unknown> }[];
    };
    expect(card.actions.map((a) => a.title)).toEqual(["Approve", "Reject"]);
    for (const a of card.actions) {
      expect(a.type).toBe("Action.Execute");
      expect(a.verb).toBe(REVIEW_VERB);
      expect(a.data.verb).toBe(REVIEW_VERB);
      expect(a.data.runId).toBe("run-1");
      expect(a.data.nodeId).toBe("review");
      expect(a.data.opening).toBe("opening-1");
    }
    expect(card.actions[0]!.data.decision).toBe("approve");
    expect(card.actions[1]!.data.decision).toBe("reject");
    expect(card.body.some((b) => b.type === "Input.Text" && b.id === "reason")).toBe(true);
  });

  it("wraps the card in a message activity attachment", () => {
    const act = buildReviewMessage(notification) as { type: string; attachments: { contentType: string }[] };
    expect(act.type).toBe("message");
    expect(act.attachments[0]!.contentType).toBe("application/vnd.microsoft.card.adaptive");
  });

  it("renders hostile outputs through the TOTAL preview fallback (SFH-2): a null-prototype output cannot throw a second time", () => {
    // `JSON.stringify` throws on circular structures; the old catch fallback
    // `String(output)` threw AGAIN on a null-prototype object (TypeError:
    // cannot convert object to primitive value), escaping the notifier's
    // Result boundary as a raw rejection. The shared total renderer must
    // produce a preview string for every hostile output class.
    const hostileOutput = Object.create(null) as unknown;
    (hostileOutput as Record<string, unknown>).self = hostileOutput; // circular AND null-prototype
    const card = buildReviewCard({ ...notification, output: hostileOutput }) as {
      body: { text?: string }[];
    };
    const texts = card.body.map((b) => b.text ?? "").join("\n");
    expect(texts).toContain("Output under review:");
    // A text preview exists (never a throw, never an empty preview).
    const preview = texts.split("Output under review:")[1] ?? "";
    expect(preview.trim().length).toBeGreaterThan(0);
  });

  it("the resolved card states the outcome and the run and gate it resolved, with no buttons", () => {
    const decided: ShownDecision = { runId: notification.runId, nodeId: notification.nodeId, action: { kind: "approve" }, by: "Alice" };
    expect(buildDecidedCard(decided)).toEqual({
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      type: "AdaptiveCard",
      version: "1.4",
      body: [
        { type: "TextBlock", size: "Large", weight: "Bolder", text: "Review recorded" },
        { type: "TextBlock", wrap: true, text: "Approved by Alice." },
        { type: "TextBlock", isSubtle: true, wrap: true, text: "run `run-1` · node `review`" },
      ],
    });
  });

  it("the resolved card takes parsed ids only: unparsed wire text, or a run id and node id swapped, does not compile", () => {
    // @ts-expect-error — a bare string is not a parsed RunId or NodeId
    const unparsed: ReviewGate = { runId: "run-1", nodeId: "review" };
    // @ts-expect-error — a NodeId is not a RunId, nor a RunId a NodeId
    const swapped: ReviewGate = { runId: notification.nodeId, nodeId: notification.runId };
    expect([unparsed, swapped]).toHaveLength(2);
  });
});

// ── notifier ─────────────────────────────────────────────────────────────────

describe("bot notifier", () => {
  it("routes to the immutable owner team's channel even when a default exists", async () => {
    const sent: { ref: { conversationId: string }; activity: unknown }[] = [];
    const connector: BotConnectorPort = { sendToConversation: async (ref, activity) => { sent.push({ ref: ref as { conversationId: string }, activity }); return ok(undefined); } };
    const conversations = createInMemoryConversationStore();
    await conversations.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:default" });
    await conversations.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });

    const res = await createBotFrameworkNotifier({ connector, conversations, cards: reviewCardsOver() }).notify(notification);

    expect(res.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.ref.conversationId).toBe("19:sales");
    expect(sent[0]!.activity).toEqual(buildReviewMessage(notification));
  });

  it("ADR-0124: a notifier with a review page sends a card whose Review button opens it", async () => {
    const sent: unknown[] = [];
    const connector: BotConnectorPort = { sendToConversation: async (_ref, activity) => { sent.push(activity); return ok(undefined); } };
    const conversations = createInMemoryConversationStore();
    await conversations.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });
    const reviewPage = (runId: string): string => `https://fugue.example.com/review?run=${runId}`;

    expect((await createBotFrameworkNotifier({ connector, conversations, cards: reviewCardsOver(), reviewPage }).notify(notification)).ok).toBe(true);
    expect(sent).toEqual([buildReviewMessage(notification, reviewPage)]);
    expect(JSON.stringify(sent)).toContain('{"type":"Action.OpenUrl","title":"Review","url":"https://fugue.example.com/review?run=run-1"}');
  });

  it("FR-028: the review card itself states the principal the gated step acts as, so no caller of buildReviewCard drops it", () => {
    const card = buildReviewCard(notification) as { body: { text?: string }[] };
    expect(card.body.map((b) => b.text)).toContain("Acts as agent agent-mail with its own permissions: mail.send.");
  });

  it("the review message is its card alone: no text, which Teams posts as a second message, and a notification summary that names the run", () => {
    expect(buildReviewMessage(notification)).toEqual({
      type: "message",
      summary: "Run run-1 is waiting for review at node review.",
      attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: buildReviewCard(notification) }],
    });
  });

  it("AS-034: a re-authorization notice is sent to the owner team's channel as its own message: a summary line and a card with no buttons naming what to present, where and until when", async () => {
    const notice = reauthorizationNoticeOf();
    const sent: { ref: { conversationId: string }; activity: unknown }[] = [];
    const connector: BotConnectorPort = { sendToConversation: async (ref, activity) => { sent.push({ ref: ref as { conversationId: string }, activity }); return ok(undefined); } };
    const conversations = createInMemoryConversationStore();
    await conversations.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });

    const res = await createBotFrameworkNotifier({ connector, conversations, cards: reviewCardsOver() }).notify(notice);

    expect(res.ok).toBe(true);
    expect(sent.map((s) => s.ref.conversationId)).toEqual(["19:sales"]);
    expect(sent[0]!.activity).toEqual(buildNoticeMessage(notice));
    const message = sent[0]!.activity as { type: string; summary: string; attachments: { contentType: string; content: { body: { type: string; text?: string }[]; actions?: unknown } }[] };
    expect(message.type).toBe("message");
    expect(message).not.toHaveProperty("text");
    expect(message.summary).toBe("Run run-77 is awaiting re-authorization at node read-sites.");
    expect(message.attachments.map((a) => a.contentType)).toEqual(["application/vnd.microsoft.card.adaptive"]);
    const card = message.attachments[0]!.content;
    // The presentation is the initiator's own call: no button on the notice.
    expect(card.actions).toBeUndefined();
    expect(JSON.stringify(card)).not.toContain("Action.");
    const texts = card.body.map((b) => b.text ?? "").join("\n");
    for (const field of ["Re-authorization required", "/runs/run-77/delegation", "X-Fugue-Delegated-Authorization", new Date(REAUTHORIZATION_UNTIL).toISOString(), String(REAUTHORIZATION_UNTIL)]) {
      expect(texts).toContain(field);
    }
  });

  it("fails closed instead of disclosing to the default channel when the owner has no team reference", async () => {
    const sent: unknown[] = [];
    const connector: BotConnectorPort = { sendToConversation: async (...args) => { sent.push(args); return ok(undefined); } };
    const conversations = createInMemoryConversationStore();
    await conversations.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:other-team" });

    const res = await createBotFrameworkNotifier({ connector, conversations, cards: reviewCardsOver() }).notify(notification);

    expect(res.ok).toBe(false);
    if (!res.ok && res.error.kind === "notification-failed") {
      expect(res.error.operation).toContain("sales");
    }
    expect(sent).toHaveLength(0);
  });

  // ── The posted card, once its gate is decided ───────────────────────────────
  const DECIDED = { runId: notification.runId, nodeId: notification.nodeId, decision: { channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: epochMsOf(1) } } satisfies DecidedGate;

  /** A notifier whose sends come to `sent`, with the edits its cards made. */
  const notifierPosting = async (sent: Awaited<ReturnType<BotConnectorPort["sendToConversation"]>>) => {
    const conversations = createInMemoryConversationStore();
    await conversations.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });
    const { edits, messages } = recordingEdits();
    const redis = createMemoryRedis();
    const connector: BotConnectorPort = { sendToConversation: async () => sent };
    return { notifier: createBotFrameworkNotifier({ connector, conversations, cards: reviewCardsOver(messages, { redis }) }), edits, redis };
  };

  it("a decision made over HTTP changes the card it posted, naming the approver", async () => {
    const { notifier, edits } = await notifierPosting(ok(postedMessage("message-1")));
    expect(await notifier.notify(notification)).toEqual(ok(undefined));
    await notifier.showDecision?.(DECIDED);
    expect(edits.map((e) => e.message)).toEqual([postedMessage("message-1")]);
    expect(JSON.stringify(edits)).toContain("Approved by admin.");
    expect(JSON.stringify(edits)).not.toContain("Action.");
  });

  it("an HTTP decision with actedBy names the bridge's person on the card, not only the token's team (#237)", async () => {
    const { notifier, edits } = await notifierPosting(ok(postedMessage("message-1")));
    await notifier.notify(notification);
    const actedBy = unwrap(parseActedBy("Alice in the bridge"));
    await notifier.showDecision?.({ ...DECIDED, decision: { ...DECIDED.decision, actedBy } });
    expect(edits.map((e) => e.message)).toEqual([postedMessage("message-1")]);
    expect(JSON.stringify(edits)).toContain("Approved by Alice in the bridge.");
    expect(JSON.stringify(edits)).not.toContain("Approved by admin.");
    expect(JSON.stringify(edits)).not.toContain("Action.");
  });

  it("a review that closed undecided loses its buttons, and says why (ADR-0137)", async () => {
    const { notifier, edits } = await notifierPosting(ok(postedMessage("message-1")));
    await notifier.notify(notification);
    await notifier.showExpired?.({ runId: notification.runId, nodeId: notification.nodeId });
    expect(edits.map((e) => e.message)).toEqual([postedMessage("message-1")]);
    expect(JSON.stringify(edits)).toContain("Nobody decided it in time");
    expect(JSON.stringify(edits)).not.toContain("Action.");
  });

  it("a withdrawn review loses its buttons and says the run was cancelled (#237)", async () => {
    const { notifier, edits } = await notifierPosting(ok(postedMessage("message-1")));
    await notifier.notify(notification);
    await notifier.showCancelled?.({ runId: notification.runId, nodeId: notification.nodeId });
    expect(edits.map((e) => e.message)).toEqual([postedMessage("message-1")]);
    expect(JSON.stringify(edits)).toContain("Review withdrawn");
    expect(JSON.stringify(edits)).toContain("The run was cancelled, so this review was withdrawn.");
    expect(JSON.stringify(edits)).not.toContain("Action.");
  });

  it("finishes a decision made in Teams whose click left the card open, naming the clicker by object id", async () => {
    const { notifier, edits } = await notifierPosting(ok(postedMessage("message-1")));
    await notifier.notify(notification);
    const teamsActivityId = unwrap(parseTeamsActivityId("activity-1"));
    const aadObjectId = unwrap(parseEntraObjectId(ALICE_OID));
    await notifier.showDecision?.({ ...DECIDED, decision: { ...DECIDED.decision, channel: "teams", approver: { kind: "teams-user", aadObjectId }, teamsActivityId } });
    expect(edits.map((e) => e.message)).toEqual([postedMessage("message-1")]);
    expect(JSON.stringify(edits)).toContain(`Approved by teams user ${ALICE_OID}.`);
  });

  it("a delivery stands though Teams named no message; a refused one, and a notice, keep nothing", async () => {
    expect(await (await notifierPosting(ok(undefined))).notifier.notify(notification)).toEqual(ok(undefined));
    const refusal = err<HostError>({ kind: "notification-failed", operation: "bot send HTTP 403" });
    const refused = await notifierPosting(refusal);
    expect(await refused.notifier.notify(notification)).toEqual(refusal);
    const notice = await notifierPosting(ok(postedMessage("message-1")));
    expect(await notice.notifier.notify(reauthorizationNoticeOf())).toEqual(ok(undefined));
    expect(await notice.notifier.notify(RUN_FAILED_NOTICE)).toEqual(ok(undefined));
    expect(JSON.stringify(buildNoticeMessage(RUN_FAILED_NOTICE))).not.toContain("Action.");
    expect([...refused.redis.keys(), ...notice.redis.keys()]).toEqual([]);
  });
});

// ── inbound handler ──────────────────────────────────────────────────────────

const okVerify: VerifyBotToken = async () => ok(undefined);

/** The run service holding `record`, the gate it is suspended at (or the ones given) awaiting a decision. */
const hitlHolding = (record: RunMetadata | null = suspendedRecord(), openGates?: readonly string[]): ApprovalService =>
  approvalServiceOver(record, { openGates: openGates?.map((gate) => gate as NodeId) });

/** What each attempt came to, in order. */
const outcomesOf = (hitl: ApprovalService): readonly string[] => hitl.audited.map((a) => a.outcome);

// ── Approver-authz fixtures (FR-041, US5, SC-006) ────────────────────────────
// The lead-desk DAG (the default suspendedRecord) is owned by team "sales".
// Alice (aadObjectId ALICE_OID) is a member of "sales" → authorized. Mallory
// (MALLORY_OID) is a member of "marketing" only → a non-member, refused. Every
// aadObjectId is an Entra object id, a GUID: the handler parses it.
const ALICE_OID = "aaaaaaaa-0000-4000-8000-00000000000a";
const MALLORY_OID = "dddddddd-0000-4000-8000-00000000000d";
const UNKNOWN_OID = "99999999-0000-4000-8000-000000000009";
/** The approvers of a config map, parsed as the composition root parses them once at boot. */
const approversOf = (raw: ApproverTeamMap): FindTeamsApprover => listedApprovers(parseApproverTeams(raw).approvers);
const FIND_APPROVER = approversOf({ [ALICE_OID]: ["sales"], [MALLORY_OID]: ["marketing"] });
// The Teams team `aadGroupId` → fugue team map (HITL_TEAM_CHANNELS).
const TEAM_CHANNELS: Record<string, string> = { "grp-sales": "sales" };
/** Build the bot deps with the FR-041 approver-map authz wiring. */
const botDeps = (
  hitl: ApprovalService,
  conversations = createInMemoryConversationStore(),
  overrides: Partial<Parameters<typeof handleBotActivity>[0]> = {},
): Parameters<typeof handleBotActivity>[0] => ({
  verify: okVerify,
  hitl,
  conversations,
  cards: reviewCardsOver(),
  findApprover: FIND_APPROVER,
  teamChannels: TEAM_CHANNELS,
  ...overrides,
});

// The clicker carries BOTH a display name and an AAD object id; authz keys on the
// id, the actor label prefers the name. Defaults to Alice (an authorized member).
const invokeActivity = (
  data: Record<string, unknown>,
  from: { name?: string; aadObjectId?: string } = { name: "Alice", aadObjectId: ALICE_OID },
  id: unknown = "activity-1",
) => ({
  type: "invoke",
  name: "adaptiveCard/action",
  id,
  from,
  value: { action: { data } },
});

const BOT_ID = "28:bot";
const HUMAN_ID = "29:alice";
const GENERAL = "19:general";
const OTHER_CHANNEL = "19:private";

/** A `conversationUpdate` as Teams sends it for a membership change in one channel of grp-sales. */
const membershipActivity = (change: Record<string, unknown>, conversationId = GENERAL, aadGroupId = "grp-sales") => ({
  type: "conversationUpdate",
  serviceUrl: TRUSTED_SERVICE_URL,
  channelId: "msteams",
  conversation: { id: conversationId },
  recipient: { id: BOT_ID },
  channelData: { team: { aadGroupId } },
  ...change,
});
const botAdded = (conversationId?: string, aadGroupId?: string) => membershipActivity({ membersAdded: [{ id: BOT_ID }] }, conversationId, aadGroupId);
const botRemoved = (conversationId?: string, aadGroupId?: string) => membershipActivity({ membersRemoved: [{ id: BOT_ID }] }, conversationId, aadGroupId);
/** The app taken out of the whole team: Teams sends no `conversationUpdate` for it. */
const appUninstalled = (aadGroupId?: string) => membershipActivity({ type: "installationUpdate", action: "remove" }, GENERAL, aadGroupId);

const salesChannelOf = async (conversations: ConversationStorePort): Promise<string | undefined> => {
  const ref = await conversations.getTeamReference("sales");
  if (!ref.ok) throw new Error(`no team reference to read: ${ref.error.kind}`);
  return ref.value?.conversationId;
};

describe("bot messages handler", () => {
  it("rejects an inbound activity with an invalid token (401)", async () => {
    const verify: VerifyBotToken = async () => err({ kind: "invalid", reason: "bad" });
    const res = await handleBotActivity(
      botDeps(hitlHolding(), undefined, { verify }),
      { authHeader: "Bearer x", activity: invokeActivity({ verb: REVIEW_VERB, runId: "run-1", nodeId: "review", decision: "approve" }) },
    );
    expect(res.status).toBe(401);
  });

  it("returns 503 when token verification is unavailable (JWKS down)", async () => {
    const verify: VerifyBotToken = async () => err({ kind: "unavailable", reason: "jwks" });
    const res = await handleBotActivity(
      botDeps(hitlHolding(), undefined, { verify }),
      { authHeader: "Bearer x", activity: {} },
    );
    expect(res.status).toBe(503);
  });

  it("captures the conversation reference when the bot is added", async () => {
    const conversations = createInMemoryConversationStore();
    const res = await handleBotActivity(
      botDeps(hitlHolding(), conversations),
      { authHeader: "Bearer x", activity: botAdded("19:team") },
    );
    expect(res.status).toBe(200);
    const ref = await conversations.getDefaultReference();
    expect(ref.ok && ref.value?.conversationId).toBe("19:team");
  });

  it("refuses to persist a conversation reference with an untrusted serviceUrl (SSRF guard)", async () => {
    const conversations = createInMemoryConversationStore();
    const res = await handleBotActivity(
      botDeps(hitlHolding(), conversations),
      { authHeader: "Bearer x", activity: { ...botAdded("19:evil"), serviceUrl: "https://attacker.example.com/" } },
    );
    expect(res.status).toBe(200);
    // Nothing persisted — the connector must never POST its bearer token there.
    const ref = await conversations.getDefaultReference();
    expect(ref.ok && ref.value).toBe(null);
  });

  // ── Per-team capture (FR-041, confidentiality routing) ───────────────────────
  it("the bot added to a MAPPED team's channel stores a per-team reference (and the default)", async () => {
    const conversations = createInMemoryConversationStore();
    const res = await handleBotActivity(
      botDeps(hitlHolding(), conversations),
      { authHeader: "Bearer x", activity: botAdded("19:sales") },
    );
    expect(res.status).toBe(200);
    // grp-sales maps to fugue team "sales" → stored under that team key.
    const team = await conversations.getTeamReference("sales");
    expect(team.ok && team.value?.conversationId).toBe("19:sales");
    // Default is still stored for back-compat/operations, never as a review-delivery fallback.
    const def = await conversations.getDefaultReference();
    expect(def.ok && def.value?.conversationId).toBe("19:sales");
  });

  it("returns 503 and does not acknowledge a mapped team reference that failed to persist", async () => {
    const base = createInMemoryConversationStore();
    const conversations = {
      ...base,
      async claimTeamReference(): Promise<Result<never, HostError>> {
        return err({ kind: "redis-unavailable", operation: "save team conversation" });
      },
    };

    const res = await handleBotActivity(
      botDeps(hitlHolding(), conversations),
      { authHeader: "Bearer x", activity: botAdded("19:sales") },
    );

    expect(res.status).toBe(503);
    expect(await base.getTeamReference("sales")).toEqual(ok(null));
    expect(await base.getDefaultReference()).toEqual(ok(null));
  });

  it("the bot added to an UNMAPPED team's channel stores only the default (no team reference)", async () => {
    const conversations = createInMemoryConversationStore();
    const res = await handleBotActivity(
      botDeps(hitlHolding(), conversations),
      { authHeader: "Bearer x", activity: botAdded("19:unknown", "grp-not-mapped") },
    );
    expect(res.status).toBe(200);
    // No fugue team for this aadGroupId → no per-team reference.
    expect(await conversations.getTeamReference("sales")).toEqual(ok(null));
    const def = await conversations.getDefaultReference();
    expect(def.ok && def.value?.conversationId).toBe("19:unknown");
  });

  it("a prototype-pollution aadGroupId (e.g. 'constructor') does NOT resolve a team (own-property only)", async () => {
    const conversations = createInMemoryConversationStore();
    const res = await handleBotActivity(
      botDeps(hitlHolding(), conversations),
      { authHeader: "Bearer x", activity: botAdded("19:evil", "constructor") },
    );
    expect(res.status).toBe(200);
    // "constructor" is an inherited key on the map object — it must NOT resolve a
    // team. No team reference is written under any team derived from it.
    expect(await conversations.getTeamReference("sales")).toEqual(ok(null));
    // The default IS captured (the inbound reference is still trusted).
    const def = await conversations.getDefaultReference();
    expect(def.ok && def.value?.conversationId).toBe("19:evil");
  });

  // ── The team's review channel (seen live, 2026-12-25) ────────────────────────
  const deliver = async (conversations: ConversationStorePort, activity: unknown, logger?: LogPort) =>
    (await handleBotActivity(botDeps(hitlHolding(), conversations, logger ? { logger } : {}), { authHeader: "Bearer x", activity })).status;

  it("adding the bot to a second channel leaves the team's reviews in the first, and warns", async () => {
    const conversations = createInMemoryConversationStore();
    const { logger, warnings } = warningLogger();
    expect(await deliver(conversations, botAdded(GENERAL), logger)).toBe(200);
    expect(await deliver(conversations, botAdded(OTHER_CHANNEL), logger)).toBe(200);
    expect(await salesChannelOf(conversations)).toBe(GENERAL);
    expect(warnings.map((w) => w.data)).toEqual([{ team: "sales" }]);
  });

  it("removing the bot from another channel keeps the team's review channel", async () => {
    const conversations = createInMemoryConversationStore();
    await deliver(conversations, botAdded(GENERAL));
    expect(await deliver(conversations, botRemoved(OTHER_CHANNEL))).toBe(200);
    expect(await salesChannelOf(conversations)).toBe(GENERAL);
  });

  it.each([
    ["removing the bot from it", botRemoved(GENERAL)],
    ["taking the app out of the team", appUninstalled()],
  ])("%s gives the team's review channel up, warns, and the next channel added takes it", async (_label, removal) => {
    const conversations = createInMemoryConversationStore();
    const { logger, warnings } = warningLogger();
    await deliver(conversations, botAdded(GENERAL));
    expect(await deliver(conversations, removal, logger)).toBe(200);
    expect(await salesChannelOf(conversations)).toBeUndefined();
    expect(warnings.map((w) => w.data)).toEqual([{ team: "sales" }]);
    await deliver(conversations, botAdded(OTHER_CHANNEL));
    expect(await salesChannelOf(conversations)).toBe(OTHER_CHANNEL);
  });

  it("taking the app out of the team gives up a review channel other than the one the event names", async () => {
    const conversations = createInMemoryConversationStore();
    await deliver(conversations, botAdded(OTHER_CHANNEL));
    await deliver(conversations, appUninstalled());
    expect(await salesChannelOf(conversations)).toBeUndefined();
  });

  it.each([
    ["a person joining", membershipActivity({ membersAdded: [{ id: HUMAN_ID }] }, OTHER_CHANNEL)],
    ["a person leaving", membershipActivity({ membersRemoved: [{ id: HUMAN_ID }] })],
    ["a channel created", membershipActivity({}, OTHER_CHANNEL)],
    ["malformed members", membershipActivity({ membersAdded: "28:bot", membersRemoved: [null, 7, { id: 1 }] }, OTHER_CHANNEL)],
    ["an app upgrade", membershipActivity({ type: "installationUpdate", action: "remove-upgrade" })],
    ["the app removed from an unmapped team", appUninstalled("grp-not-mapped")],
    ["the bot added with no conversation to post to", { ...botAdded(), conversation: undefined }],
  ])("%s stores nothing and gives nothing up", async (_label, activity) => {
    const empty = createInMemoryConversationStore();
    expect(await deliver(empty, activity)).toBe(200);
    expect(await empty.getDefaultReference()).toEqual(ok(null));
    expect(await salesChannelOf(empty)).toBeUndefined();
    const held = createInMemoryConversationStore();
    await deliver(held, botAdded(GENERAL));
    await deliver(held, activity);
    expect(await salesChannelOf(held)).toBe(GENERAL);
  });

  it("a removal that names no team gives nothing up, and says so", async () => {
    const conversations = createInMemoryConversationStore();
    const { logger, warnings } = warningLogger();
    await deliver(conversations, botAdded(GENERAL));
    expect(await deliver(conversations, { ...botRemoved(GENERAL), channelData: {} }, logger)).toBe(200);
    expect(await salesChannelOf(conversations)).toBe(GENERAL);
    expect(warnings).toEqual([{ message: "hitl/bot: the bot was removed, but the activity names no team — no review channel given up", data: { conversationId: GENERAL } }]);
  });

  it("returns 503 when the review channel could not be given up, so Bot Framework sends the removal again", async () => {
    const conversations: ConversationStorePort = {
      ...createInMemoryConversationStore(),
      releaseTeamReference: async () => err({ kind: "redis-unavailable", operation: "DEL" }),
    };
    expect(await deliver(conversations, botRemoved(GENERAL))).toBe(503);
  });

  const click = (hitl: ApprovalService, data: Record<string, unknown>, id: unknown = "activity-1") =>
    handleBotActivity(botDeps(hitl), { authHeader: "Bearer x", activity: invokeActivity(data, undefined, id) });
  const approveCard = { verb: REVIEW_VERB, runId: "run-1", nodeId: "review", decision: "approve" };
  const ALICE_REF = { kind: "teams-user", aadObjectId: ALICE_OID } as const;

  it("records the reject-with-no-reason default ('(no reason provided)')", async () => {
    const hitl = hitlHolding();
    await click(hitl, { ...approveCard, decision: "reject" });
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "reject", reason: "(no reason provided)" });
  });

  it("returns a 'Malformed review action.' message when runId/nodeId are missing", async () => {
    const hitl = hitlHolding();
    const res = await click(hitl, { verb: REVIEW_VERB, decision: "approve" });
    expect(res.status).toBe(200);
    expect((res.body as { type: string; value: string }).value).toBe("Malformed review action.");
    expect(hitl.requests).toEqual([]);
  });

  it.each([
    ["missing", "missing"],
    ["empty", ""],
    ["not a string", 7],
  ])("AS-043: a click whose activity id is %s is no attempt: 'Malformed review action.', nothing recorded or audited, and a warning names the run and node", async (_label, id) => {
    const { logger, warnings } = warningLogger();
    const hitl = hitlHolding();
    const { id: _dropped, ...withoutId } = invokeActivity(approveCard);
    const activity = id === "missing" ? withoutId : invokeActivity(approveCard, undefined, id);
    const res = await handleBotActivity(botDeps(hitl, undefined, { logger }), { authHeader: "Bearer x", activity });
    expect(res.status).toBe(200);
    expect((res.body as { type: string; value: string }).value).toBe("Malformed review action.");
    expect(hitl.requests).toEqual([]);
    expect(warnings).toEqual([
      { message: "hitl/bot: malformed review action refused", data: { reason: "missing-activity-id", runId: "run-1", nodeId: "review" } },
    ]);
  });

  it.each([
    ["runId/nodeId are missing", { verb: REVIEW_VERB, decision: "approve" }, "missing-run-or-node-id"],
    ["the runId is malformed", { ...approveCard, runId: "../secret" }, "invalid-run-id"],
    ["the nodeId is malformed", { ...approveCard, nodeId: "../secret" }, "invalid-node-id"],
  ])("a malformed review action (%s) is logged with why it was refused", async (_label, data, reason) => {
    const { logger, warnings } = warningLogger();
    const res = await handleBotActivity(botDeps(hitlHolding(), undefined, { logger }), { authHeader: "Bearer x", activity: invokeActivity(data) });
    expect((res.body as { value: string }).value).toBe("Malformed review action.");
    expect(warnings.map((w) => [w.message, w.data?.reason])).toEqual([["hitl/bot: malformed review action refused", reason]]);
  });

  it("a click naming a decision the card never offers is no attempt: 'Unknown decision', nothing recorded, and a warning names the run, node and decision", async () => {
    const { logger, warnings } = warningLogger();
    const hitl = hitlHolding();
    const res = await handleBotActivity(botDeps(hitl, undefined, { logger }), {
      authHeader: "Bearer x",
      activity: invokeActivity({ ...approveCard, decision: "bogus" }),
    });
    expect(res.status).toBe(200);
    expect((res.body as { type: string; value: string }).value).toBe("Unknown decision 'bogus'.");
    expect(hitl.requests).toEqual([]);
    expect(warnings).toEqual([
      { message: "hitl/bot: review action with an unknown decision refused", data: { runId: "run-1", nodeId: "review", decision: "bogus" } },
    ]);
  });

  it("a click with an unknown decision and no activity id is malformed first: the activity id is checked before the decision", async () => {
    const { logger, warnings } = warningLogger();
    const hitl = hitlHolding();
    const { id: _dropped, ...withoutId } = invokeActivity({ ...approveCard, decision: "bogus" });
    const res = await handleBotActivity(botDeps(hitl, undefined, { logger }), { authHeader: "Bearer x", activity: withoutId });
    expect((res.body as { value: string }).value).toBe("Malformed review action.");
    expect(hitl.requests).toEqual([]);
    expect(warnings.map((w) => w.data?.reason)).toEqual(["missing-activity-id"]);
  });

  it("AS-043: an approve click decides the card's gate once, naming the clicker by object id and the activity id, and refreshes the card", async () => {
    const hitl = hitlHolding();
    const res = await click(hitl, approveCard, "activity-approve");
    expect(res.status).toBe(200);
    expect((res.body as { type: string }).type).toBe("application/vnd.microsoft.card.adaptive");
    expect(JSON.stringify(res.body)).toContain("Approved by Alice.");
    const decided: unknown = await hitl.decisionAt("review");
    expect(decided).toEqual({ action: { kind: "approve" }, channel: "teams", approver: ALICE_REF, teamsActivityId: "activity-approve", decidedAtMs: 1 });
    expect(outcomesOf(hitl)).toEqual(["accepted"]);
  });

  it("AS-043: a redelivered click answered duplicate gets the same reply as the accepted one", async () => {
    const hitl = hitlHolding();
    const accepted = await click(hitl, approveCard, "activity-1");
    const redelivered = await click(hitl, approveCard, "activity-1");
    expect(redelivered).toEqual(accepted);
    expect(outcomesOf(hitl)).toEqual(["accepted", "duplicate"]);
  });

  // ── The card everyone else sees (seen live, 2026-12-25) ─────────────────────
  const inChannel = { serviceUrl: TRUSTED_SERVICE_URL, conversation: { id: GENERAL }, replyToId: "message-1" };
  const clickInChannel = (deps: Parameters<typeof botDeps>[2], hitl = hitlHolding(), activity: Record<string, unknown> = inChannel) =>
    handleBotActivity(botDeps(hitl, undefined, deps), { authHeader: "Bearer x", activity: { ...invokeActivity(approveCard), ...activity } });

  it.each(["accepted", "duplicate"] as const)("a click answered %s edits the card's message, so every approver sees who decided", async (outcome) => {
    const { edits, messages } = recordingEdits();
    const hitl = hitlHolding();
    // A duplicate is the redelivery of a click already accepted, whose own edit is not this row's.
    if (outcome === "duplicate") await clickInChannel({}, hitl);
    const res = await clickInChannel({ cards: reviewCardsOver(messages) }, hitl);
    expect(outcomesOf(hitl).at(-1)).toBe(outcome);
    const decided = (res.body as { value: unknown }).value;
    expect(JSON.stringify(decided)).toContain("Approved by Alice.");
    await Bun.sleep(0);
    expect(edits).toEqual([{
      message: postedMessage("message-1", GENERAL),
      activity: { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: decided }] },
    }]);
  });

  it("a click that decided nothing edits nothing: not a late one, a refused one, or one on an unknown run", async () => {
    const { edits, messages } = recordingEdits();
    const late = hitlHolding(suspendedRecord({ status: { kind: "completed", output: 1 } }));
    const refused = hitlHolding(suspendedRecord({ ownerTeam: markTeam("marketing") }));
    const unknownRun = hitlHolding(null);
    for (const hitl of [late, refused, unknownRun]) await clickInChannel({ cards: reviewCardsOver(messages) }, hitl);
    expect([late, refused, unknownRun].map(outcomesOf)).toEqual([["not-pending"], ["unauthorized"], ["not-pending"]]);
    await Bun.sleep(0);
    expect(edits).toEqual([]);
  });

  it("a card update that throws is logged with its gate, and the clicker still gets the outcome", async () => {
    const { logger, warnings } = warningLogger();
    const res = await clickInChannel({ cards: { showDecision: async () => { throw new Error("boom"); } }, logger });
    expect(JSON.stringify(res.body)).toContain("Approved by Alice.");
    await Bun.sleep(0);
    expect(warnings).toEqual([{ message: "hitl/bot: a click's decision could not be shown on its review cards", data: { runId: "run-1", nodeId: "review", error: expect.stringContaining("boom") } }]);
  });

  const UNREACHED = "hitl/bot: no review card is known to show the outcome on";
  it.each([
    ["the edit fails", inChannel, "hitl/bot: a finished review's card still looks open in Teams"],
    ["the click names no message", { ...inChannel, replyToId: undefined }, UNREACHED],
    ["the click names an empty message id", { ...inChannel, replyToId: "" }, UNREACHED],
    ["the click names no service URL", { ...inChannel, serviceUrl: undefined }, UNREACHED],
    ["the click names no conversation", { ...inChannel, conversation: undefined }, UNREACHED],
  ])("when %s the clicker still gets the outcome, and a warning says the others do not", async (_label, activity, warning) => {
    const { logger, warnings } = warningLogger();
    const { messages } = recordingEdits(err({ kind: "notification-failed", operation: "bot token endpoint HTTP 401" }));
    const res = await clickInChannel({ cards: reviewCardsOver(messages, { logger }) }, undefined, activity);
    expect(JSON.stringify(res.body)).toContain("Approved by Alice.");
    await Bun.sleep(0);
    expect(warnings.map((w) => [w.message, w.data?.runId])).toEqual([[warning, "run-1"]]);
  });

  it("the clicker's answer does not wait for the edit", async () => {
    const res = await clickInChannel({ cards: reviewCardsOver({ editMessage: () => new Promise(() => {}) }) });
    expect(res.status).toBe(200);
  });

  it("maps reject with the card's reason input", async () => {
    const hitl = hitlHolding();
    const res = await click(hitl, { ...approveCard, decision: "reject", reason: "wrong tone" });
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "reject", reason: "wrong tone" });
    expect(JSON.stringify(res.body)).toContain("Rejected by Alice.");
  });

  /** A card in the answer would replace, for the clicker, the one that says who decided. */
  const saidToClicker = (res: BotResponse): string => {
    const body = res.body as { type: string; value: string };
    expect(res.status).toBe(200);
    expect(body.type).toBe("application/vnd.microsoft.activity.message");
    return body.value;
  };

  it("an authorized click on an already-resolved run tells the clicker its status and leaves the card alone", async () => {
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "completed", output: 1 } }));
    expect(saidToClicker(await click(hitl, approveCard))).toBe("This review is already completed.");
  });

  it("a click on a review that closed undecided says so", async () => {
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "failed", error: { kind: "review-expired", nodeId: "review" as NodeId } } }));
    expect(saidToClicker(await click(hitl, approveCard))).toBe("Nobody decided this review in time, so the run has ended.");
  });

  it("a click between the closing of an undecided gate and the end of its run is not told that somebody decided", async () => {
    const hitl = hitlHolding(suspendedRecord(), []);
    expect(saidToClicker(await click(hitl, approveCard))).toBe("This review is no longer open.");
  });

  it("a second click at a gate another click decided, the run not yet resumed, says it is no longer open and leaves the decision alone", async () => {
    const hitl = hitlHolding();
    await click(hitl, approveCard, "activity-1");
    expect(saidToClicker(await click(hitl, { ...approveCard, decision: "reject", reason: "too late" }, "activity-2"))).toBe("This review is no longer open.");
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "approve" });
  });

  it("a not-pending click while the run is still transient (queued/running) keeps the card with a 'still being prepared' message", async () => {
    // The card's notify fires from INSIDE the slice while status is still
    // `running` (the `suspended` status not yet folded back into the store).
    // A click the pending marker did not admit must NOT render a resolved card
    // (which would hide the still-open, re-approvable gate): it gets a plain
    // "still being prepared" MESSAGE activity, not an adaptive card.
    for (const transient of [{ kind: "running" } as const, { kind: "queued" } as const]) {
      const hitl = hitlHolding(suspendedRecord({ status: transient }));
      expect(saidToClicker(await click(hitl, approveCard))).toBe("This review is still being prepared; please try again in a moment.");
    }
  });

  it("a click during the running window the pending marker admits is accepted: the gate decides, not the status", async () => {
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "running" } }), ["review"]);
    const res = await click(hitl, approveCard);
    expect(JSON.stringify(res.body)).toContain("Approved by Alice.");
  });

  it("a stale card's click decides only the card's own gate, never the run's later one, and its clicker is told it moved on", async () => {
    // The run has resumed and re-parked at a LATER gate ("review-2"); the click
    // arrives from the old card-A ("review"). It is an attempt at gate "review",
    // so it can never approve gate B, which the reviewer never saw.
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "suspended", nodeId: "review-2" as NodeId, prompt: nonEmptyString("ok?") } }));
    expect(saidToClicker(await click(hitl, approveCard))).toBe("This review has moved on to a later step; answer that one instead.");
    expect<unknown>(hitl.audited).toMatchObject([{ outcome: "not-pending", nodeId: "review" }]);
    expect(await hitl.decisionAt("review-2")).toBeNull();
  });

  /** What Teams posts back for a button of the card asking about `hitl`'s open review. */
  const postedCard = async (hitl: ApprovalService) => {
    const card = buildReviewCard(reviewNotificationOf({ opening: await hitl.openingAt("review") })) as { actions: { title: string; data: Record<string, unknown> }[] };
    return (title: "Approve" | "Reject") => card.actions.find((a) => a.title === title)!.data;
  };

  it("ADR-0139: a card decides the review it asks about, and not a later one at the same gate", async () => {
    const hitl = hitlHolding();
    const old = await postedCard(hitl);
    await hitl.reopen("review");
    expect(saidToClicker(await click(hitl, old("Approve"), "activity-1"))).toBe("This review is no longer open.");
    expect(outcomesOf(hitl)).toEqual(["not-pending"]);
    expect(await hitl.decisionAt("review")).toBeNull();

    const current = await postedCard(hitl);
    expect(JSON.stringify((await click(hitl, current("Reject"), "activity-2")).body)).toContain("Rejected by Alice.");
    expect((await hitl.decisionAt("review"))?.action).toMatchObject({ kind: "reject" });
  });

  it("a card posted by an older host names no opening, and still decides its gate", async () => {
    const hitl = hitlHolding();
    await click(hitl, approveCard);
    expect(hitl.requests.map((r) => r.gate)).toEqual([{ kind: "named", nodeId: "review" as NodeId }]);
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "approve" });
  });

  it.each([7, "", null])("a card whose opening is no opening (%j) is malformed: logged with why, nothing recorded", async (opening) => {
    const { logger, warnings } = warningLogger();
    const hitl = hitlHolding();
    const res = await handleBotActivity(botDeps(hitl, undefined, { logger }), { authHeader: "Bearer x", activity: invokeActivity({ ...approveCard, opening }) });
    expect(saidToClicker(res)).toBe("Malformed review action.");
    expect(warnings).toEqual([{ message: "hitl/bot: malformed review action refused", data: { reason: "invalid-opening", runId: "run-1", nodeId: "review" } }]);
    expect(hitl.requests).toEqual([]);
  });

  it("answers 'Failed to record the decision' when the service fails — a run it could not load included — and logs the run and error kind", async () => {
    const errors: { readonly message: string; readonly data?: Readonly<Record<string, unknown>> | undefined }[] = [];
    const logger: LogPort = { info: () => {}, warn: () => {}, error: (message, data) => { errors.push({ message, data }); } };
    for (const operation of ["SET NX", "GET run"]) {
      const hitl: ApprovalService = { ...hitlHolding(), recordApproval: async () => err({ kind: "redis-unavailable", operation }) };
      const res = await handleBotActivity(botDeps(hitl, undefined, { logger }), { authHeader: "Bearer x", activity: invokeActivity(approveCard) });
      expect((res.body as { value: string }).value).toBe("Failed to record the decision; please retry.");
    }
    expect(errors).toEqual([
      { message: "hitl/bot: recordApproval failed", data: { runId: "run-1", error: "redis-unavailable" } },
      { message: "hitl/bot: recordApproval failed", data: { runId: "run-1", error: "redis-unavailable" } },
    ]);
  });

  it("AS-043: the handler reads no run itself: it hands the service the clicker as verified, the card's gate and the activity id", async () => {
    const hitl: ApprovalService = { ...hitlHolding(), getRun: async () => { throw new Error("the handler must not read the run"); } };
    const res = await click(hitl, approveCard, "activity-request");
    expect(JSON.stringify(res.body)).toContain("Approved by Alice.");
    const [request] = hitl.requests;
    expect(request?.channel === "teams" && request.clicker.kind === "teams-approver" ? String(request.clicker.aadObjectId) : undefined).toBe(ALICE_OID);
    expect(request?.channel === "teams" ? [String(request.teamsActivityId), request.gate] : undefined).toEqual(["activity-request", { kind: "named", nodeId: "review" as NodeId }]);
  });

  it("rejects a malformed runId off the wire ('Malformed review action.') without recording", async () => {
    const hitl = hitlHolding();
    // "../secret" contains '/' and '.', neither permitted by ID_PATTERN.
    const res = await click(hitl, { ...approveCard, runId: "../secret" });
    expect(res.status).toBe(200);
    expect((res.body as { type: string; value: string }).value).toBe("Malformed review action.");
    expect(hitl.requests).toEqual([]);
  });

  it.each([
    ["a plain JSON array", [approveCard]],
    ["an array carrying the review fields", Object.assign([], approveCard)],
  ])("AS-043: card action data that is %s is not a JSON object: parsed as none, no attempt made", async (_label, data) => {
    const hitl = hitlHolding();
    const activity = { type: "invoke", name: "adaptiveCard/action", id: "activity-array", from: { name: "Alice", aadObjectId: ALICE_OID }, value: { action: { data } } };
    const res = await handleBotActivity(botDeps(hitl), { authHeader: "Bearer x", activity });
    expect(res).toEqual({ status: 200 });
    expect(hitl.requests).toEqual([]);
  });

  it("ignores a card action that isn't ours (foreign verb)", async () => {
    const hitl = hitlHolding();
    const res = await click(hitl, { verb: "someone.else", runId: "x", nodeId: "y", decision: "approve" });
    expect(res.status).toBe(200);
    expect(hitl.requests).toEqual([]);
  });
});

// ── Approver team-authz (FR-041, US5, SC-006) — PARITY with the HTTP path ─────
// The Teams button path must authorize the clicking user against the run's
// owning team exactly as `http/handlers/runs.ts#createApproveRunHandler` does:
// a member decides the gate; a non-member / unknown user makes an unauthorized
// attempt (audited by the service), and no decision is written.
describe("bot messages handler — approver authorization (FR-041, SC-006)", () => {
  const approve = { verb: REVIEW_VERB, runId: "run-1", nodeId: "review", decision: "approve" };
  const REFUSAL = "You are not authorized to act on this review.";

  /** One approve click on run-1/review by `from`, through the handler under `deps`. */
  const clickApprove = (hitl: ApprovalService, from: { name?: string; aadObjectId?: string }, deps: Partial<Parameters<typeof handleBotActivity>[0]> = {}) =>
    handleBotActivity(botDeps(hitl, undefined, deps), { authHeader: "Bearer x", activity: invokeActivity(approve, from) });

  /** The generic refusal: one unauthorized attempt, NO decision stored (SC-006 — zero side effect). */
  const expectRefusedUnrecorded = async (res: BotResponse, hitl: ApprovalService): Promise<void> => {
    expect(res.status).toBe(200);
    expect((res.body as { type: string; value: string }).value).toBe(REFUSAL);
    expect(outcomesOf(hitl)).toEqual(["unauthorized"]);
    expect(await hitl.decisionAt("review")).toBeNull();
  };

  /** A refreshed card, the click's approval stored at the gate. */
  const expectApproved = async (res: BotResponse, hitl: ApprovalService): Promise<void> => {
    expect(res.status).toBe(200);
    expect((res.body as { type: string }).type).toBe("application/vnd.microsoft.card.adaptive");
    expect(outcomesOf(hitl)).toEqual(["accepted"]);
    expect((await hitl.decisionAt("review"))?.action).toEqual({ kind: "approve" });
  };

  it("a member of the run's team (resolved from aadObjectId) records the decision", async () => {
    const hitl = hitlHolding();
    // Alice (ALICE_OID) ∈ "sales", the lead-desk DAG's team.
    await expectApproved(await clickApprove(hitl, { name: "Alice", aadObjectId: ALICE_OID }), hitl);
  });

  it("SC-006 / AS-043: a NON-MEMBER's click is an unauthorized attempt naming the clicker, and no decision is attempted", async () => {
    const hitl = hitlHolding();
    // Mallory (MALLORY_OID) ∈ "marketing" only — NOT the lead-desk team "sales".
    // The load-bearing parity assertion: NO decision recorded for a non-member.
    await expectRefusedUnrecorded(await clickApprove(hitl, { name: "Mallory", aadObjectId: MALLORY_OID }), hitl);
    expect<unknown>(hitl.audited).toEqual([
      { runId: "run-1", atMs: 1, outcome: "unauthorized", channel: "teams", approver: { kind: "teams-user", aadObjectId: MALLORY_OID }, teamsActivityId: "activity-1" },
    ]);
  });

  it("an UNKNOWN aadObjectId (not in HITL_APPROVER_TEAMS) fails closed — no record", async () => {
    const hitl = hitlHolding();
    await expectRefusedUnrecorded(await clickApprove(hitl, { name: "Eve", aadObjectId: UNKNOWN_OID }), hitl);
    // The handler hands the service the object id as unmapped; the service refuses it.
    expect(hitl.requests.map((r) => (r.channel === "teams" ? r.clicker.kind : r.channel))).toEqual(["unmapped"]);
  });

  it.each<[string, { name?: string; aadObjectId?: unknown }, string]>([
    ["a mapped approver of another team", { name: "Mallory", aadObjectId: MALLORY_OID }, "mapped-approver-not-admitted"],
    ["an object id the approver-team map does not hold", { name: "Eve", aadObjectId: UNKNOWN_OID }, "object-id-unmapped"],
    ["no object id", { name: "Anon" }, "object-id-absent"],
    ["a malformed object id", { name: "Alice", aadObjectId: "aad-alice" }, "object-id-malformed"],
    ["a non-string object id", { name: "Alice", aadObjectId: 42 }, "object-id-malformed"],
  ])("a refused click by %s is logged as refused, naming the run and why the clicker was refused", async (_label, from, cause) => {
    const { logger, warnings } = warningLogger();
    const hitl = hitlHolding();
    await clickApprove(hitl, from as { name?: string; aadObjectId?: string }, { logger });
    expect(warnings).toEqual([{ message: "hitl/bot: decision refused — approver not authorized for the run's team", data: { runId: "run-1", cause } }]);
  });

  it("a click whose clicker could not be checked decides nothing, says so without naming the run, and is an error in the log (ADR-0128)", async () => {
    const hitl = hitlHolding();
    const errors: unknown[] = [];
    const logger: LogPort = { info: () => {}, warn: () => {}, error: (message, data) => { errors.push({ message, data }); } };
    const res = await clickApprove(hitl, { name: "Alice", aadObjectId: ALICE_OID }, { logger, findApprover: async () => err({ kind: "directory-timeout" }) });
    expect(res).toEqual({
      status: 200,
      body: {
        statusCode: 200,
        type: "application/vnd.microsoft.activity.message",
        value: "Whether you may act on this review could not be checked, so nothing was recorded. Please try again in a moment, and tell whoever runs this service if it keeps happening.",
      },
    });
    expect(hitl.requests).toEqual([]);
    expect(await hitl.decisionAt("review")).toBeNull();
    expect(errors).toEqual([{
      message: "hitl/bot: decision not taken — whether the clicker may approve could not be checked",
      data: { runId: "run-1", error: "Microsoft Graph did not answer in time" },
    }]);
  });

  it("a click with no usable object id asks nobody who approves", async () => {
    const asked: string[] = [];
    const findApprover: FindTeamsApprover = async (oid) => { asked.push(oid); return ok(undefined); };
    await clickApprove(hitlHolding(), { name: "Anon" }, { findApprover });
    await clickApprove(hitlHolding(), { name: "Alice", aadObjectId: "aad-alice" }, { findApprover });
    expect(asked).toEqual([]);
  });

  it.each([
    ["a non-GUID string", "aad-alice"],
    ["an empty string", ""],
    ["a GUID with trailing text", `${ALICE_OID}x`],
    ["a number", 42],
  ])("a click whose aadObjectId is %s is a malformed id: an unknown approver, refused with no record", async (_label, malformed) => {
    // Even a key the map happens to hold must not match an unparsed id.
    const hitl = hitlHolding();
    const res = await clickApprove(hitl, { name: "Alice", aadObjectId: malformed as string }, {
      findApprover: approversOf({ [ALICE_OID]: ["sales"], [MALLORY_OID]: ["marketing"], "aad-alice": ["sales"] }),
    });
    await expectRefusedUnrecorded(res, hitl);
  });

  it("an upper-case spelling of a mapped approver's GUID is the same approver (GUIDs compare without case)", async () => {
    const hitl = hitlHolding();
    await expectApproved(await clickApprove(hitl, { name: "Alice", aadObjectId: ALICE_OID.toUpperCase() }), hitl);
  });

  it("AS-043: a click carrying NO aadObjectId fails closed as an unauthorized attempt by an unknown approver — no record", async () => {
    const hitl = hitlHolding();
    // Only a display name, no aadObjectId — unidentifiable, refused.
    await expectRefusedUnrecorded(await clickApprove(hitl, { name: "Anon" }), hitl);
    expect(hitl.audited.map((a) => a.approver)).toEqual([{ kind: "unknown" }]);
  });

  it("DAG removal does not revoke the persisted owner's authorized approver", async () => {
    const hitl = hitlHolding(suspendedRecord({ dagId: "removed-dag" as DagId }));
    await expectApproved(await clickApprove(hitl, { name: "Alice", aadObjectId: ALICE_OID }), hitl);
  });

  it("a member of a DIFFERENT team than the run's is refused (cross-team isolation)", async () => {
    // The run is owned by "marketing"; Alice ∈ "sales" only. Even though Alice is
    // a known approver, she is not a member of THIS run's team → refused.
    const hitl = hitlHolding(suspendedRecord({ ownerTeam: markTeam("marketing") }));
    await expectRefusedUnrecorded(await clickApprove(hitl, { name: "Alice", aadObjectId: ALICE_OID }), hitl);
  });

  // ── Authz-before-disclosure: no run existence/status oracle for the unauthorized ──
  // Authorization runs BEFORE any run-state check (PARITY with the HTTP path,
  // which authorizes before revealing `run-not-suspended`). So an unauthorized
  // clicker — a verified Bot-Framework user who is a mapped approver of ANOTHER
  // team — must receive the SAME generic refusal regardless of whether the probed
  // run is completed, moved-on, or non-existent: they learn neither that the run
  // exists nor its lifecycle stage. Mallory (∈ "marketing") is not on the
  // lead-desk team "sales".
  it("oracle-close: an unauthorized clicker probing an ALREADY-COMPLETED run gets the generic refusal, not its status", async () => {
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "completed", output: 1 } }));
    await expectRefusedUnrecorded(await clickApprove(hitl, { name: "Mallory", aadObjectId: MALLORY_OID }), hitl);
  });

  it("oracle-close: an unauthorized clicker probing a MOVED-ON run gets the generic refusal, not 'moved on'", async () => {
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "suspended", nodeId: "review-2" as NodeId, prompt: nonEmptyString("ok?") } }));
    await expectRefusedUnrecorded(await clickApprove(hitl, { name: "Mallory", aadObjectId: MALLORY_OID }), hitl);
  });

  it("oracle-close / AS-043: a probe for a NON-EXISTENT run returns the generic refusal, not 'not found': an unknown-run attempt, which decides nothing", async () => {
    // No record → no owning team to authorize against: the attempt is an
    // unknown-run one (nothing was authorized, so it decides nothing), audited
    // as not-pending naming no gate. The reply is the unauthorized one, so
    // a missing run is no existence oracle.
    const hitl = hitlHolding(null);
    const res = await clickApprove(hitl, { name: "Mallory", aadObjectId: MALLORY_OID });
    expect(res.status).toBe(200);
    expect((res.body as { type: string; value: string }).value).toBe(REFUSAL);
    expect<unknown>(hitl.audited).toEqual([
      { runId: "run-1", atMs: 1, outcome: "not-pending", channel: "teams", approver: { kind: "teams-user", aadObjectId: MALLORY_OID }, teamsActivityId: "activity-1" },
    ]);
  });

  it.each<[string, { readonly name?: string; readonly aadObjectId?: string }]>([
    ["a mapped approver", { name: "Alice", aadObjectId: ALICE_OID }],
    ["an unmapped object id", { name: "Eve", aadObjectId: UNKNOWN_OID }],
    ["no object id", { name: "Anon" }],
  ])("a click by %s on a run the store does not hold leaves one operator warning naming the run and the cause, never the object id", async (_label, from) => {
    const { logger, warnings } = warningLogger();
    const hitl = hitlHolding(null);
    await clickApprove(hitl, from, { logger });
    expect(warnings).toEqual([{ message: "hitl/bot: decision refused — the run is unknown", data: { runId: "run-1", cause: "run-unknown" } }]);
    expect(JSON.stringify(warnings)).not.toContain(from.aadObjectId ?? "no-object-id-sent");
  });

  it("an AUTHORIZED member STILL sees run status after authz (reorder preserves legitimate disclosure)", async () => {
    // Authorized users keep getting the run's status — the reorder gates
    // disclosure on authz, it does not suppress it for members.
    const hitl = hitlHolding(suspendedRecord({ status: { kind: "completed", output: 1 } }));
    const res = await clickApprove(hitl, { name: "Alice", aadObjectId: ALICE_OID });
    expect(res).toEqual({ status: 200, body: { statusCode: 200, type: "application/vnd.microsoft.activity.message", value: "This review is already completed." } });
    expect<unknown>(hitl.audited).toMatchObject([{ outcome: "not-pending", approver: { aadObjectId: ALICE_OID } }]);
  });
});

// ── serviceUrl allowlist ───────────────────────────────────────────────────

describe("isTrustedBotServiceUrl", () => {
  it("accepts the Microsoft Bot Framework / Teams service hosts over https", () => {
    expect(isTrustedBotServiceUrl("https://smba.trafficmanager.net/amer/")).toBe(true);
    expect(isTrustedBotServiceUrl("https://smba.trafficmanager.net/emea/")).toBe(true);
    expect(isTrustedBotServiceUrl("https://uksouth.smba.trafficmanager.net/uk/")).toBe(true);
    expect(isTrustedBotServiceUrl("https://api.botframework.com")).toBe(true);
    expect(isTrustedBotServiceUrl("https://x.skype.com/")).toBe(true);
  });

  it("rejects http, foreign hosts, look-alikes, and unparseable values", () => {
    expect(isTrustedBotServiceUrl("http://smba.trafficmanager.net/amer/")).toBe(false); // not https
    expect(isTrustedBotServiceUrl("https://attacker.example.com/")).toBe(false);
    expect(isTrustedBotServiceUrl("https://smba.trafficmanager.net.evil.com/")).toBe(false); // suffix look-alike
    expect(isTrustedBotServiceUrl("https://evilbotframework.com/")).toBe(false); // not a dot-suffix
    expect(isTrustedBotServiceUrl("not a url")).toBe(false);
    expect(isTrustedBotServiceUrl("")).toBe(false);
  });
});

// ── Redis ConversationStore ─────────────────────────────────────────────────
// Over the adapters' shared in-memory RedisPort (createMemoryRedis): its
// inspection half reads the keys a store wrote, and `seed` arranges bytes as
// another writer would leave them.

describe("createRedisConversationStore", () => {
  // Tenant-prefixed key (AD-4 / FR-013 / SC-001).
  const REF_KEY = "fugue:tenant-a:hitl:bot:convref:default";

  it("round-trips the default reference and returns null when unset", async () => {
    const store = createRedisConversationStore(createMemoryRedis().port, TENANT);
    expect((await store.getDefaultReference())).toEqual(ok(null));
    await store.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:abc" });
    const got = await store.getDefaultReference();
    expect(got.ok && got.value?.conversationId).toBe("19:abc");
  });

  it("writes the default reference under the bound tenant's prefix", async () => {
    const redis = createMemoryRedis();
    const store = createRedisConversationStore(redis.port, TENANT);
    await store.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:abc" });
    expect(redis.keys()).toEqual([REF_KEY]);
  });

  it("errs internal-invariant-violated on a corrupt (non-JSON) stored reference", async () => {
    const redis = createMemoryRedis();
    redis.seed(REF_KEY, "{not json");
    const store = createRedisConversationStore(redis.port, TENANT);
    const got = await store.getDefaultReference();
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.kind).toBe("internal-invariant-violated");
  });

  it.each<[string, string, string]>([
    ["non-JSON", "{not json", "hitl/bot: corrupt conversation reference (malformed JSON)"],
    ["wrong-shape", '{"serviceUrl":""}', "hitl/bot: corrupt conversation reference (invalid shape)"],
  ])("a %s stored reference is refused as corrupt, logged once with its reason, and its bytes never reach the caller", async (_label, stored, logged) => {
    const errors: { readonly message: string; readonly data: Record<string, unknown> | undefined }[] = [];
    const logger: LogPort = { info: () => {}, warn: () => {}, error: (message, data) => { errors.push({ message, data }); } };
    const redis = createMemoryRedis();
    redis.seed(REF_KEY, stored);
    const store = createRedisConversationStore(redis.port, TENANT, logger);
    const got = await store.getDefaultReference();
    expect(got).toEqual(err({ kind: "internal-invariant-violated", message: "corrupt conversation reference", context: {} }));
    expect(errors.map((e) => e.message)).toEqual([logged]);
    expect(JSON.stringify(got)).not.toContain(stored);
  });

  it("a corrupt per-team reference is refused the same way", async () => {
    const redis = createMemoryRedis();
    redis.seed("fugue:tenant-a:hitl:bot:convref:team:sales", '{"conversationId":"19:x"}');
    const got = await createRedisConversationStore(redis.port, TENANT).getTeamReference("sales");
    expect(got).toEqual(err({ kind: "internal-invariant-violated", message: "corrupt conversation reference", context: {} }));
  });

  it("writes default and per-team references under the tenant prefix with no expiry", async () => {
    const redis = createMemoryRedis();
    const store = createRedisConversationStore(redis.port, TENANT);
    await store.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:abc" });
    await store.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });
    const teamKey = "fugue:tenant-a:hitl:bot:convref:team:sales";
    expect([...redis.keys()].sort()).toEqual([REF_KEY, teamKey].sort());
    expect(redis.ttlSecOf(REF_KEY)).toBeUndefined();
    expect(redis.ttlSecOf(teamKey)).toBeUndefined();
  });

  it("propagates a Redis get failure", async () => {
    const broken = { ...createMemoryRedis().port, async get(): Promise<Result<string | null, HostError>> { return err({ kind: "redis-unavailable", operation: "GET" }); } };
    const store = createRedisConversationStore(broken, TENANT);
    const got = await store.getDefaultReference();
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error.kind).toBe("redis-unavailable");
  });

  // ── Per-team conversation routing (FR-041) ──────────────────────────────────
  it("round-trips PER-TEAM references under distinct keys; one team's ref does not leak to another", async () => {
    const store = createRedisConversationStore(createMemoryRedis().port, TENANT);
    // A team with no reference returns null; the notifier treats that as no route and fails closed.
    expect(await store.getTeamReference("sales")).toEqual(ok(null));

    await store.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });
    await store.claimTeamReference("marketing", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:marketing" });

    const sales = await store.getTeamReference("sales");
    const marketing = await store.getTeamReference("marketing");
    expect(sales.ok && sales.value?.conversationId).toBe("19:sales");
    expect(marketing.ok && marketing.value?.conversationId).toBe("19:marketing");
    // The default key is independent of any team key.
    expect(await store.getDefaultReference()).toEqual(ok(null));
  });

  it("the in-memory store routes per-team references the same way (parity)", async () => {
    const store = createInMemoryConversationStore();
    expect(await store.getTeamReference("sales")).toEqual(ok(null));
    await store.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:sales" });
    const got = await store.getTeamReference("sales");
    expect(got.ok && got.value?.conversationId).toBe("19:sales");
    // A different team still has no reference — no cross-team leakage.
    expect(await store.getTeamReference("marketing")).toEqual(ok(null));
  });

  // ── The team's review channel ───────────────────────────────────────────────
  const refIn = (conversationId: string, serviceUrl = TRUSTED_SERVICE_URL) => ({ serviceUrl, conversationId });
  const STORES: readonly [string, () => ConversationStorePort][] = [
    ["in-memory", createInMemoryConversationStore],
    ["Redis", () => createRedisConversationStore(createMemoryRedis().port, TENANT)],
  ];

  it.each(STORES)("%s: whatever the order of adds and removals, a team's reviews stay in the first channel added until the bot leaves it", async (_label, createStore) => {
    const channel = fc.constantFrom("19:a", "19:b", "19:c");
    const step = fc.oneof(
      fc.record({ kind: fc.constant("add" as const), channel }),
      fc.record({ kind: fc.constant("remove" as const), channel }),
      fc.constant({ kind: "uninstall" as const }),
    );
    await fc.assert(fc.property(fc.array(step, { maxLength: 12 }), async (steps) => {
      const store = createStore();
      let holder: string | undefined;
      for (const s of steps) {
        if (s.kind === "add") {
          const expected = holder === undefined ? "claimed" : holder === s.channel ? "renewed" : "held-elsewhere";
          expect(await store.claimTeamReference("sales", refIn(s.channel))).toEqual(ok(expected));
          holder ??= s.channel;
        } else {
          const gone = holder !== undefined && (s.kind === "uninstall" || s.channel === holder);
          const removal = s.kind === "uninstall" ? { kind: "team" as const } : { kind: "channel" as const, conversationId: s.channel };
          expect(await store.releaseTeamReference("sales", removal)).toEqual(ok(gone));
          if (gone) holder = undefined;
        }
        expect(await salesChannelOf(store)).toBe(holder);
      }
    }), { numRuns: 60 });
  });

  it.each(STORES)("%s: the holding channel's own claim renews its service URL; another channel's changes nothing", async (_label, createStore) => {
    const store = createStore();
    const moved = "https://smba.trafficmanager.net/emea/";
    await store.claimTeamReference("sales", refIn("19:a"));
    await store.claimTeamReference("sales", refIn("19:a", moved));
    await store.claimTeamReference("sales", refIn("19:b"));
    expect(await store.getTeamReference("sales")).toEqual(ok(refIn("19:a", moved)));
  });

  it.each(STORES)("%s: of two channels added at once, exactly one takes the reviews", async (_label, createStore) => {
    const store = createStore();
    const claims = await Promise.all(["19:a", "19:b"].map((id) => store.claimTeamReference("sales", refIn(id))));
    expect(claims.map((c) => c.ok && c.value).toSorted()).toEqual(["claimed", "held-elsewhere"]);
  });

  const SALES_KEY = "fugue:tenant-a:hitl:bot:convref:team:sales";
  /** A Redis store in which another writer acts once, right after the store first reads the team's key. */
  const storeRacing = (meanwhile: (other: ConversationStorePort) => Promise<unknown>) => {
    const { port } = createMemoryRedis();
    const other = createRedisConversationStore(port, TENANT);
    let raced = false;
    const store = createRedisConversationStore({
      ...port,
      get: async (key) => {
        const read = await port.get(key);
        if (!raced) { raced = true; await meanwhile(other); }
        return read;
      },
    }, TENANT);
    return { store, other };
  };

  it("a renewal never undoes a removal and another channel's claim made while it was reading", async () => {
    const { store, other } = storeRacing(async (o) => {
      await o.releaseTeamReference("sales", { kind: "team" });
      await o.claimTeamReference("sales", refIn("19:b"));
    });
    await other.claimTeamReference("sales", refIn("19:a"));
    expect(await store.claimTeamReference("sales", refIn("19:a"))).toEqual(ok("held-elsewhere"));
    expect(await salesChannelOf(other)).toBe("19:b");
  });

  it("a renewal whose channel was removed while it was reading claims it again", async () => {
    const { store, other } = storeRacing((o) => o.releaseTeamReference("sales", { kind: "team" }));
    await other.claimTeamReference("sales", refIn("19:a"));
    expect(await store.claimTeamReference("sales", refIn("19:a"))).toEqual(ok("claimed"));
  });

  it("a channel removal keeps a reference written while it was reading", async () => {
    const moved = refIn("19:a", "https://smba.trafficmanager.net/emea/");
    const { store, other } = storeRacing((o) => o.claimTeamReference("sales", moved));
    await other.claimTeamReference("sales", refIn("19:a"));
    expect(await store.releaseTeamReference("sales", { kind: "channel", conversationId: "19:a" })).toEqual(ok(false));
    expect(await other.getTeamReference("sales")).toEqual(ok(moved));
  });

  it("a claim on a key that keeps vanishing gives up with an error after three tries, so the event is sent again", async () => {
    let tries = 0;
    const { port } = createMemoryRedis();
    const store = createRedisConversationStore({ ...port, setNx: async () => { tries += 1; return ok(false); } }, TENANT);
    expect(await store.claimTeamReference("sales", refIn("19:a"))).toEqual(err({ kind: "redis-unavailable", operation: `claim ${SALES_KEY}: it kept changing` }));
    expect(tries).toBe(3);
  });

  const DOWN: HostError = { kind: "redis-unavailable", operation: "test" };
  const down = async () => err(DOWN);
  const claimSales = (store: ConversationStorePort) => store.claimTeamReference("sales", refIn("19:a"));
  const removeChannel = (store: ConversationStorePort) => store.releaseTeamReference("sales", { kind: "channel", conversationId: "19:a" });
  const removeTeam = (store: ConversationStorePort) => store.releaseTeamReference("sales", { kind: "team" });
  it.each([
    ["a claim's create", { setNx: down }, claimSales],
    ["a claim's read", { get: down }, claimSales],
    ["a claim's renewal", { setAllIfValues: down }, claimSales],
    ["a channel removal's read", { get: down }, removeChannel],
    ["a channel removal's delete", { compareAndDelete: down }, removeChannel],
    ["a team removal's delete", { del: down }, removeTeam],
  ])("a Redis failure of %s is the store's error, never an ok", async (_label, broken, act) => {
    const { port } = createMemoryRedis();
    await claimSales(createRedisConversationStore(port, TENANT));
    expect(await act(createRedisConversationStore({ ...port, ...broken }, TENANT))).toEqual(err(DOWN));
  });

  it("a renewed reference still never expires", async () => {
    const redis = createMemoryRedis();
    const store = createRedisConversationStore(redis.port, TENANT);
    await claimSales(store);
    expect(await claimSales(store)).toEqual(ok("renewed"));
    expect(redis.ttlSecOf(SALES_KEY)).toBeUndefined();
  });

  it("a corrupt team reference refuses a claim, and taking the app out of the team clears it", async () => {
    const redis = createMemoryRedis();
    redis.seed("fugue:tenant-a:hitl:bot:convref:team:sales", "{not json");
    const store = createRedisConversationStore(redis.port, TENANT);
    expect((await store.claimTeamReference("sales", refIn("19:a"))).ok).toBe(false);
    expect((await store.releaseTeamReference("sales", { kind: "channel", conversationId: "19:a" })).ok).toBe(false);
    expect(await store.releaseTeamReference("sales", { kind: "team" })).toEqual(ok(true));
    expect(await store.claimTeamReference("sales", refIn("19:a"))).toEqual(ok("claimed"));
  });

  // ── Cross-tenant isolation (SECURITY: AD-4 / FR-013 / SC-001) ───────────────
  it("two conversation stores over one Redis never collide on default OR per-team refs (SAME team name)", async () => {
    const redis = createMemoryRedis();
    const a = createRedisConversationStore(redis.port, TENANT);
    const b = createRedisConversationStore(redis.port, OTHER_TENANT);

    await a.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:a-default" });
    await b.saveDefaultReference({ serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:b-default" });
    // SAME team name "sales" in both tenants — only the tenant prefix separates them.
    await a.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:a-sales" });
    await b.claimTeamReference("sales", { serviceUrl: TRUSTED_SERVICE_URL, conversationId: "19:b-sales" });

    // Each store reads back ONLY its own tenant's references — never the other's.
    const aDef = await a.getDefaultReference();
    const bDef = await b.getDefaultReference();
    const aSales = await a.getTeamReference("sales");
    const bSales = await b.getTeamReference("sales");
    expect(aDef.ok && aDef.value?.conversationId).toBe("19:a-default");
    expect(bDef.ok && bDef.value?.conversationId).toBe("19:b-default");
    expect(aSales.ok && aSales.value?.conversationId).toBe("19:a-sales");
    expect(bSales.ok && bSales.value?.conversationId).toBe("19:b-sales");

    // Every persisted key is under its OWN tenant prefix; the two sets are disjoint.
    const keys = redis.keys();
    expect(keys.every((k) => k.startsWith("fugue:tenant-a:hitl:bot:") || k.startsWith("fugue:tenant-b:hitl:bot:"))).toBe(true);
    expect(keys.filter((k) => k.startsWith("fugue:tenant-a:hitl:bot:")).length).toBe(2);
    expect(keys.filter((k) => k.startsWith("fugue:tenant-b:hitl:bot:")).length).toBe(2);
    // Pin the EXACT per-team key builder output (teamRefKey, conversation-store.ts:54):
    // tenant prefix + namespace + team discriminator, fully literal. A regression
    // that dropped the tenant segment or changed the namespace would slip past the
    // prefix/disjointness checks above but not this exact-literal assertion.
    expect(keys).toContain("fugue:tenant-a:hitl:bot:convref:team:sales");
    expect(keys).toContain("fugue:tenant-b:hitl:bot:convref:team:sales");
  });
});
