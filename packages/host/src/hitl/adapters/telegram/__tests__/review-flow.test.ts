/**
 * A review in Telegram (ADR-0138) from its message to its decision: the notifier
 * and the press handler over the production run service and Redis stores, and a
 * Telegram that keeps each message as its readers see it.
 */

import { describe, expect, it } from "bun:test";
import { err, ok } from "@fuguejs/framework";
import type { NodeId, RunId } from "@fuguejs/framework";
import { createMemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import type { MemoryRedisPort } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import { markTeam } from "../../../../domain/auth.js";
import { durationOfMs, epochMsOf } from "../../../../domain/duration.js";
import type { HostError } from "../../../../domain/host-error.js";
import { parseTelegramMessageId, parseTelegramUserId } from "../../../../domain/telegram-id.js";
import { parseTelegramApprovers, parseTelegramChats } from "../../../../domain/telegram-settings.js";
import { approvalServiceOver, suspendedRecord } from "../../../__tests__/fixtures/approval-service.js";
import type { ApprovalService } from "../../../__tests__/fixtures/approval-service.js";
import { unwrap } from "../../../__tests__/fixtures/identity-generators.js";
import { telegramPresserIn } from "../../../identity.js";
import { parseTelegramPressId } from "../../../types.js";
import type { RunMetadata } from "../../../types.js";
import { reviewNotificationOf, RUN_FAILED_NOTICE } from "../../__tests__/fixtures/run-notifications.js";
import { tenantOf, warningLogger } from "../../bot/__tests__/fixtures/review-cards.js";
import type { TelegramApi, TelegramButton, TelegramFailure } from "../ports.js";
import { createTelegramNotifier } from "../notifier.js";
import { createPressHandler } from "../press-handler.js";
import { createTelegramReviewMessages } from "../review-messages.js";
import { createRedisPostedReviewStore, createRedisPressStore } from "../stores.js";

const LISTED = 7;
const OTHER_TEAMS = 8;
const STRANGER = 9;
const CHAT = -100;
const GATE = { runId: "run-1" as RunId, nodeId: "review" as NodeId };
const DOWN: HostError = { kind: "redis-unavailable", operation: "test" };
const REFUSED: TelegramFailure = { kind: "refused", status: 400, description: "Bad Request: chat not found", retryAfter: durationOfMs(1) };

/** The chat as its members see it. */
const fakeTelegram = () => {
  const messages: { chat: number; text: string; buttons: readonly TelegramButton[] }[] = [];
  const answers: { readonly text: string; readonly prominence: string }[] = [];
  /** `lost`: the message arrives, and the answer that says so does not. */
  const down: { send: false | "refused" | "lost"; edit: boolean; answer: boolean } = { send: false, edit: false, answer: false };
  const api: Omit<TelegramApi, "getUpdates"> = {
    sendMessage: async (chat, { text }, buttons) => {
      if (down.send === "refused") return err(REFUSED);
      messages.push({ chat, text, buttons });
      if (down.send === "lost") return err({ kind: "unreachable", cause: "TimeoutError" });
      return ok(unwrap(parseTelegramMessageId(messages.length)));
    },
    editMessage: async (_chat, message, { text }) => {
      if (down.edit) return err(REFUSED);
      Object.assign(messages[message - 1] ?? {}, { text, buttons: [] });
      return ok(undefined);
    },
    answerPress: async (_press, text, prominence) => {
      if (down.answer) throw new Error("no answer");
      answers.push({ text, prominence });
      return ok(undefined);
    },
  };
  return { api, messages, answers, down };
};

const page = (runId: RunId): string => `https://fugue.example.com/review?run=${runId}`;

const flow = ({ record = suspendedRecord(), redis = createMemoryRedis().port, hitl = approvalServiceOver(record), reviewPage }: {
  readonly record?: RunMetadata | null;
  readonly redis?: MemoryRedisPort;
  readonly hitl?: ApprovalService;
  readonly reviewPage?: typeof page;
} = {}) => {
  const telegram = fakeTelegram();
  const { logger, warnings } = warningLogger();
  const kept = { ttlSec: 600 };
  const presses = createRedisPressStore(redis, tenantOf("tenant-a"), kept);
  const messages = createTelegramReviewMessages({ api: telegram.api, store: createRedisPostedReviewStore(redis, tenantOf("tenant-a"), kept), logger });
  const notifier = createTelegramNotifier({ api: telegram.api, presses, messages, chats: unwrap(parseTelegramChats({ sales: CHAT })), reviewPage });
  /** Asks for the review the gate now waits for. */
  const ask = async () => notifier.notify(reviewNotificationOf({ opening: await hitl.openingAt(GATE.nodeId) }));
  const approvers = unwrap(parseTelegramApprovers({ [LISTED]: ["sales"], [OTHER_TEAMS]: ["ops"] }));
  const handle = createPressHandler({ api: telegram.api, presses, messages, hitl, approvers, logger });

  const button = (label: string, message = 0): string => telegram.messages[message]?.buttons.find(({ text }) => text.includes(label))?.data ?? "no such button";
  /** What Telegram delivers when `from` presses the button carrying `data`. */
  const press = (data: string, { from = LISTED, id = "press-1" }: { readonly from?: number; readonly id?: string } = {}) =>
    handle({
      updateId: 1,
      press: { id, from: { id: from, is_bot: false, first_name: "Ada", last_name: "Lovelace" }, data, message: { message_id: 1, date: 0, chat: { id: CHAT, type: "group" } } },
    });
  return { ...telegram, hitl, approvers, notifier, ask, warnings, handle, button, press };
};

/** A Redis that loses where each message was posted, and nothing else. */
const messagesNotKept = (): MemoryRedisPort => {
  const redis = createMemoryRedis().port;
  return { ...redis, setNx: async (key, value, opts) => (key.includes(":messages:") ? err(DOWN) : redis.setNx(key, value, opts)) };
};

/** Posted, and ready to be pressed. */
const postedFlow = async (options: Parameters<typeof flow>[0] = {}) => {
  const posted = flow(options);
  expect(await posted.ask()).toEqual(ok(undefined));
  return posted;
};

describe("a review is posted", () => {
  it("to its team's chat, with both buttons, each within Telegram's 64 bytes", async () => {
    const { messages } = await postedFlow();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ chat: CHAT, buttons: [{ text: "✅ Approve" }, { text: "❌ Reject" }] });
    for (const { data } of messages[0]?.buttons ?? []) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
  });

  it("nowhere when its team has no chat, never in another team's", async () => {
    const { notifier, messages } = flow();
    expect(await notifier.notify(reviewNotificationOf({ ownerTeam: markTeam("ops") }))).toMatchObject({ error: { kind: "notification-failed" } });
    expect(messages).toEqual([]);
  });

  it("a refusal says why, for the hook to try again", async () => {
    const { notifier, down } = flow();
    down.send = "refused";
    expect(await notifier.notify(reviewNotificationOf())).toEqual(err({
      kind: "notification-failed",
      operation: "Telegram send: Telegram refused: HTTP 400, Bad Request: chat not found",
    }));
  });

  it("a notice has no buttons, and one that cannot be sent says why", async () => {
    const { notifier, messages, down } = flow();
    expect(await notifier.notify(RUN_FAILED_NOTICE)).toEqual(ok(undefined));
    expect(messages).toMatchObject([{ chat: CHAT, buttons: [] }]);
    down.send = "refused";
    expect(await notifier.notify(RUN_FAILED_NOTICE)).toMatchObject({ error: { kind: "notification-failed", operation: expect.stringContaining("chat not found") } });
  });

  it("with the review page's link, when the host has one", async () => {
    const { messages } = await postedFlow({ reviewPage: page });
    expect(messages[0]?.text).toContain(page(GATE.runId));
  });
});

describe("a listed user presses", () => {
  it.each([
    ["Approve", { kind: "approve" }, "Approved."],
    ["Reject", { kind: "reject", reason: "(no reason provided)" }, "Rejected."],
  ] as const)("%s: the gate is decided in their name, and the message says so without buttons", async (label, action, said) => {
    const { press, button, hitl, answers, messages } = await postedFlow();
    expect(await press(button(label))).toBe("handled");
    expect(await hitl.decisionAt("review")).toMatchObject({ channel: "telegram", approver: { kind: "telegram-user", telegramUserId: LISTED }, telegramPressId: "press-1", action });
    expect(answers).toEqual([{ text: said, prominence: "passing" }]);
    expect(messages[0]?.text).toContain(`${said.replace(".", "")} by Ada Lovelace.`);
    expect(messages[0]?.buttons).toEqual([]);
  });

  it("the same press delivered twice decides once, and is audited as the one it is", async () => {
    const { press, button, hitl, messages } = await postedFlow();
    const data = button("Approve");
    await press(data);
    await press(data);
    expect(hitl.audited.map(({ outcome }) => outcome)).toEqual(["accepted", "duplicate"]);
    expect(messages[0]?.text).toContain("Approved by Ada Lovelace.");
  });

  it("delivered again before its message was closed, it is the same decision, and the message is closed then", async () => {
    const interrupted = await postedFlow();
    const data = interrupted.button("Approve");
    // As after a host killed right after the decision: recorded, and nothing shown.
    await interrupted.hitl.recordApproval(GATE.runId, {
      channel: "telegram", presser: telegramPresserIn(interrupted.approvers, unwrap(parseTelegramUserId(LISTED))),
      telegramPressId: unwrap(parseTelegramPressId("press-1")), gate: { kind: "named", nodeId: GATE.nodeId }, action: { kind: "approve" },
    });
    await interrupted.press(data);
    expect(interrupted.hitl.audited.map(({ outcome }) => outcome)).toEqual(["accepted", "duplicate"]);
    expect(interrupted.messages[0]?.text).toContain("Approved by Ada Lovelace.");
  });

  it("at a gate somebody else decided, is told so and changes nothing", async () => {
    const { press, button, hitl, messages, answers } = await postedFlow();
    const before = messages[0]?.text;
    await hitl.recordApproval(GATE.runId, { channel: "http", identity: { kind: "admin" }, gate: { kind: "current" }, action: { kind: "approve" } });
    await press(button("Reject"));
    expect((await hitl.decisionAt("review"))?.channel).toBe("http");
    expect(answers).toEqual([{ text: "This review is no longer open.", prominence: "alert" }]);
    expect(messages[0]?.text).toBe(before);
  });
});

describe("a gate opened again, by a run sent back to it", () => {
  it.each<[string, { readonly redis?: () => MemoryRedisPort; readonly send?: "lost"; readonly edit?: true }, string | undefined]>([
    ["whose message was closed", {}, undefined],
    ["whose message could not be closed", { edit: true }, "a finished review's message still looks open in Telegram"],
    ["whose message could not be kept", { redis: messagesNotKept }, "the review message was posted, but only a click on it will update it"],
    ["whose message arrived although its send failed", { send: "lost" }, undefined],
  ])("is not decided by a button of the earlier review %s, and is by its own", async (_which, { redis, send = false, edit = false }, warned) => {
    const { hitl, ask, button, press, answers, down, notifier, warnings } = flow(redis === undefined ? {} : { redis: redis() });
    Object.assign(down, { send, edit });
    expect((await ask()).ok).toBe(send === false);
    const old = button("Approve");
    await notifier.showExpired?.(GATE);
    if (warned !== undefined) expect(warnings[0]?.message).toBe(`hitl/telegram: ${warned}`);

    Object.assign(down, { send: false, edit: false });
    await hitl.reopen(GATE.nodeId);
    expect(await ask()).toEqual(ok(undefined));
    await press(old);
    expect(await hitl.decisionAt(GATE.nodeId)).toBeNull();
    expect(hitl.audited).toMatchObject([{ outcome: "not-pending", channel: "telegram" }]);
    expect(answers).toEqual([{ text: "This review is no longer open.", prominence: "alert" }]);

    await press(button("Reject", 1), { id: "press-2" });
    expect(await hitl.decisionAt(GATE.nodeId)).toMatchObject({ action: { kind: "reject" } });
  });
});

describe("somebody who may not decide", () => {
  it.each([
    ["an unlisted user in the same chat", STRANGER, "user-unlisted"],
    ["an approver of another team", OTHER_TEAMS, "not-the-runs-team"],
  ])("%s is refused, audited and logged without their id, and the review stays open", async (_who, from, cause) => {
    const { press, button, hitl, messages, answers, warnings } = await postedFlow();
    await press(button("Approve"), { from });
    expect(await hitl.decisionAt("review")).toBeNull();
    expect(hitl.audited).toMatchObject([{ outcome: "unauthorized", channel: "telegram", approver: { kind: "telegram-user", telegramUserId: from } }]);
    expect(answers).toEqual([{ text: "You are not authorized to act on this review.", prominence: "alert" }]);
    expect(warnings).toEqual([{ message: "hitl/telegram: decision refused", data: { runId: "run-1", cause } }]);
    expect(messages[0]?.buttons).toHaveLength(2);
  });

  it("an unknown run is answered as they are", async () => {
    const { press, button, answers } = await postedFlow({ record: null });
    await press(button("Approve"));
    expect(answers).toEqual([{ text: "You are not authorized to act on this review.", prominence: "alert" }]);
  });
});

describe("a press that could not be decided", () => {
  const failingWith = (error: HostError): ApprovalService => ({ ...approvalServiceOver(suspendedRecord()), recordApproval: async () => err(error) });

  it("is wanted again, unanswered, while Redis is away: when it is read, and when it is decided", async () => {
    const redis = createMemoryRedis().port;
    const away = { now: false };
    const flaky: MemoryRedisPort = { ...redis, get: async (key) => (away.now ? err(DOWN) : redis.get(key)) };
    const reading = await postedFlow({ redis: flaky });
    const data = reading.button("Approve");
    away.now = true;
    expect(await reading.press(data)).toBe("retry");
    away.now = false;
    expect(await reading.press(data)).toBe("handled");
    expect(reading.answers).toEqual([{ text: "Approved.", prominence: "passing" }]);

    const deciding = await postedFlow({ hitl: failingWith(DOWN) });
    expect(await deciding.press(deciding.button("Approve"))).toBe("retry");
    expect(deciding.answers).toEqual([]);
  });

  it("for a fault that would only repeat, is given up and its presser told, so the presses behind it go on", async () => {
    const { press, button, answers } = await postedFlow({ hitl: failingWith({ kind: "internal-invariant-violated", message: "corrupt", context: {} }) });
    expect(await press(button("Approve"))).toBe("handled");
    expect(answers).toEqual([{ text: "The decision could not be recorded. Please press again in a moment.", prominence: "alert" }]);
  });

  it("a throw is given up and its presser told, even when telling them throws too", async () => {
    const throwing: ApprovalService = { ...approvalServiceOver(suspendedRecord()), recordApproval: async () => { throw new Error("boom"); } };
    const { press, button, answers, down, warnings } = await postedFlow({ hitl: throwing });
    expect(await press(button("Approve"))).toBe("handled");
    expect(answers).toEqual([{ text: "The decision could not be recorded. Please press again in a moment.", prominence: "alert" }]);
    expect(warnings).toEqual([]);
    down.answer = true;
    expect(await press(button("Approve"))).toBe("handled");
  });
});

describe("an update that is no review's press", () => {
  it.each<[string, unknown]>([
    ["no press at all", undefined],
    ["a press of no readable shape", { id: 5 }],
  ])("%s is passed over", async (_what, press) => {
    const { handle, answers } = flow();
    expect(await handle({ updateId: 1, press })).toBe("handled");
    expect(answers).toEqual([]);
  });

  it.each(["other:approve:AAAAAAAAAAAAAAAAAAAAAA", "fugue:reroute:AAAAAAAAAAAAAAAAAAAAAA", "fugue:approve:short", "fugue:approve:AAAAAAAAAAAAAAAAAAAAAA:x"])(
    "a button carrying %p is answered and decides nothing", async (data) => {
      const { press, hitl, answers } = await postedFlow();
      expect(await press(data)).toBe("handled");
      expect(hitl.requests).toEqual([]);
      expect(answers).toEqual([{ text: "This button belongs to no review.", prominence: "alert" }]);
    });
});

describe("the message once its review is over", () => {
  const decided = (channel: "http" | "telegram") => ({
    ...GATE,
    decision: {
      ...(channel === "http"
        ? { channel, approver: { kind: "admin" } } as const
        : { channel, approver: { kind: "telegram-user", telegramUserId: unwrap(parseTelegramUserId(LISTED)) }, telegramPressId: unwrap(parseTelegramPressId("press-1")) } as const),
      action: { kind: "approve" } as const,
      decidedAtMs: epochMsOf(1),
    },
  });

  it("says who decided over HTTP, and has no buttons", async () => {
    const { notifier, messages } = await postedFlow();
    await notifier.showDecision?.(decided("http"));
    expect(messages[0]).toMatchObject({ buttons: [], text: expect.stringContaining("Approved by admin.") });
  });

  it("finishes a press whose host stopped before it showed anything, and else leaves the presser's name standing", async () => {
    const stopped = await postedFlow();
    await stopped.notifier.showDecision?.(decided("telegram"));
    expect(stopped.messages[0]?.text).toContain(`Approved by telegram user ${LISTED}.`);

    const shown = await postedFlow();
    await shown.press(shown.button("Approve"));
    await shown.notifier.showDecision?.(decided("telegram"));
    expect(shown.messages[0]?.text).toContain("Approved by Ada Lovelace.");
    expect(shown.warnings).toEqual([]);
  });

  it("is closed by the press on it although it was never kept", async () => {
    const { press, button, messages, warnings } = await postedFlow({ redis: messagesNotKept() });
    expect(warnings).toMatchObject([{ message: "hitl/telegram: the review message was posted, but only a click on it will update it" }]);
    await press(button("Approve"));
    expect(messages[0]).toMatchObject({ buttons: [], text: expect.stringContaining("Approved by Ada Lovelace.") });
  });

  it("says that nobody decided in time", async () => {
    const { notifier, messages } = await postedFlow();
    await notifier.showExpired?.(GATE);
    expect(messages[0]).toMatchObject({ buttons: [], text: expect.stringContaining("Nobody decided it in time") });
  });
});
