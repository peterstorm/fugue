/**
 * The review cards standing in Teams (#158): where each was posted, and what a
 * decision does to them, over the production Redis store and an in-memory Redis.
 */

import { describe, expect, it } from "bun:test";
import { err, ok } from "@fuguejs/framework";
import type { HumanAction, NodeId, RunId } from "@fuguejs/framework";
import { createMemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import type { MemoryRedis } from "../../../../adapters/__tests__/fixtures/memory-redis.js";
import type { HostError } from "../../../../domain/host-error.js";
import type { RedisPort } from "../../../../ports.js";
import { buildDecidedCard } from "../card.js";
import type { ReviewGate, ShownDecision } from "../../review-outcome.js";
import type { MessageEditPort, PostedMessage, ReviewCardStorePort } from "../ports.js";
import { createRedisReviewCardStore } from "../review-card-store.js";
import { createReviewCards } from "../review-cards.js";
import { postedMessage, recordingEdits, reviewCardsOver, tenantOf, warningLogger } from "./fixtures/review-cards.js";

const gateOf = (runId: string, nodeId: string): ReviewGate => ({ runId: runId as RunId, nodeId: nodeId as NodeId });
const GATE = gateOf("run-1", "review");
const KEY = "fugue:tenant-a:hitl:bot:cards:run-1\x1freview";
const FIRST = postedMessage("message-1");
const SECOND = postedMessage("message-2");
const THIRD = postedMessage("message-3");
const DOWN: HostError = { kind: "redis-unavailable", operation: "test" };
const down = async () => err(DOWN);

const storeOver = (redis = createMemoryRedis(), tenant = "tenant-a") => createRedisReviewCardStore(redis.port, tenantOf(tenant), { ttlSec: 600 });

describe("the review card store", () => {
  it("lists every message kept for a gate, in order, and removes only the ones a filter names", async () => {
    const store = storeOver();
    expect(await store.list(GATE)).toEqual(ok([]));
    await store.add(GATE, FIRST);
    await store.add(GATE, SECOND);
    expect(await store.list(GATE)).toEqual(ok([FIRST, SECOND]));
    expect(await store.remove(GATE, (message) => message.messageId === FIRST.messageId)).toEqual(ok(undefined));
    expect(await store.list(GATE)).toEqual(ok([SECOND]));
    expect(await store.remove(GATE, (message) => message.messageId === FIRST.messageId)).toEqual(ok(undefined));
    expect(await store.list(GATE)).toEqual(ok([SECOND]));
    expect(await store.remove(GATE, (message) => message.messageId === SECOND.messageId)).toEqual(ok(undefined));
    expect(await store.list(GATE)).toEqual(ok([]));
  });

  it("keeps each gate, run and tenant apart, and expires with the run", async () => {
    const redis = createMemoryRedis({ now: () => 0 });
    const store = storeOver(redis);
    await store.add(GATE, FIRST);
    expect(redis.keys()).toEqual([KEY]);
    expect(redis.ttlSecOf(KEY)).toBe(600);
    for (const other of [gateOf("run-1", "review-2"), gateOf("run-2", "review")]) expect(await store.list(other)).toEqual(ok([]));
    expect(await storeOver(redis, "tenant-b").list(GATE)).toEqual(ok([]));
    expect(await store.list(GATE)).toEqual(ok([FIRST]));
  });

  /** A store whose first `times` reads of `redis` are each followed by another caller, before it uses the answer. */
  const interruptedStore = (redis: MemoryRedis, meanwhile: () => Promise<unknown>, times = 1) => {
    let left = times;
    const get: RedisPort["get"] = async (key) => {
      const read = await redis.port.get(key);
      if (left-- > 0) await meanwhile();
      return read;
    };
    return createRedisReviewCardStore({ ...redis.port, get }, tenantOf("tenant-a"), { ttlSec: 600 });
  };

  it("a card kept while the gate's cards are being removed is kept, and the removal leaves it", async () => {
    const redis = createMemoryRedis();
    const other = storeOver(redis);
    await other.add(GATE, FIRST);
    expect(await interruptedStore(redis, () => other.add(GATE, SECOND)).remove(GATE, (message) => message.messageId === FIRST.messageId)).toEqual(ok(undefined));
    expect(await other.list(GATE)).toEqual(ok([SECOND]));
  });

  it("two removers at once: both messages are removed and neither removal is lost", async () => {
    const redis = createMemoryRedis();
    const other = storeOver(redis);
    await other.add(GATE, FIRST);
    await other.add(GATE, SECOND);
    expect(await interruptedStore(redis, async () => expect(await other.remove(GATE, (message) => message.messageId === SECOND.messageId)).toEqual(ok(undefined)))
      .remove(GATE, (message) => message.messageId === FIRST.messageId)).toEqual(ok(undefined));
    expect(await other.list(GATE)).toEqual(ok([]));
  });

  it.each([
    ["removed", [FIRST], (other: ReviewCardStorePort) => other.remove(GATE, (message) => message.messageId === FIRST.messageId), [SECOND]],
    ["first kept", [], (other: ReviewCardStorePort) => other.add(GATE, FIRST), [FIRST, SECOND]],
    ["added to", [FIRST], (other: ReviewCardStorePort) => other.add(GATE, THIRD), [FIRST, THIRD, SECOND]],
  ])("an add whose gate's cards are %s meanwhile starts over, bringing back none and losing none", async (_label, before, meanwhile, after) => {
    const redis = createMemoryRedis({ now: () => 0 });
    const other = storeOver(redis);
    for (const message of before) await other.add(GATE, message);
    expect(await interruptedStore(redis, () => meanwhile(other)).add(GATE, SECOND)).toEqual(ok(undefined));
    expect(redis.ttlSecOf(KEY)).toBe(600);
    expect(await other.list(GATE)).toEqual(ok(after));
  });

  it("gives up as an error, having written nothing, when the gate's cards keep changing", async () => {
    const redis = createMemoryRedis();
    const other = storeOver(redis);
    await other.add(GATE, SECOND);
    const removed = await interruptedStore(redis, () => other.add(GATE, FIRST), Infinity).remove(GATE, (message) => message.messageId === SECOND.messageId);
    expect(!removed.ok && removed.error.kind).toBe("redis-unavailable");
    expect(await other.list(GATE)).toEqual(ok([SECOND, FIRST, FIRST, FIRST]));
  });

  it.each([
    ["not JSON", "{not json"],
    ["another shape", '{"messageId":"1"}'],
    ["a message with an empty id", JSON.stringify([{ ...FIRST, messageId: "" }])],
    ["a message with a field no store wrote", JSON.stringify([{ ...FIRST, extra: 1 }])],
  ])("refuses stored bytes that are %s as corrupt, and never adds to them", async (_label, stored) => {
    const redis = createMemoryRedis();
    redis.seed(KEY, stored);
    const added = await storeOver(redis).add(GATE, SECOND);
    expect(!added.ok && added.error.kind).toBe("internal-invariant-violated");
    expect(redis.value(KEY)).toBe(stored);
    const listed = await storeOver(redis).list(GATE);
    expect(!listed.ok && listed.error.kind).toBe("internal-invariant-violated");
    const removed = await storeOver(redis).remove(GATE, () => true);
    expect(!removed.ok && removed.error.kind).toBe("internal-invariant-violated");
    expect(redis.value(KEY)).toBe(stored);
  });

  it.each([
    ["an add's read", { get: down }, "add"],
    ["an add's write", { setIfValue: down }, "add"],
    ["a list's read", { get: down }, "list"],
    ["a remove's read", { get: down }, "remove"],
    ["a remove's delete", { compareAndDelete: down }, "remove"],
    ["a remove's write", { setIfValue: down }, "remove"],
  ] as const)("a Redis failure of %s is the store's error", async (label, broken, act) => {
    const redis = createMemoryRedis();
    await storeOver(redis).add(GATE, FIRST);
    if (label === "a remove's write") await storeOver(redis).add(GATE, SECOND);
    const store = createRedisReviewCardStore({ ...redis.port, ...broken }, tenantOf("tenant-a"), { ttlSec: 600 });
    let result: unknown;
    if (act === "add") result = await store.add(GATE, SECOND);
    else if (act === "list") result = await store.list(GATE);
    else result = await store.remove(GATE, (message) => message.messageId === FIRST.messageId);
    expect<unknown>(result).toEqual(err(DOWN));
  });
});

const DECISION: ShownDecision = { ...GATE, action: { kind: "approve" }, by: "realm user alice" };
const cardMessageOf = (decision: ShownDecision) => ({
  type: "message",
  attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: buildDecidedCard(decision) }],
});
const STILL_OPEN = "hitl/bot: a finished review's card still looks open in Teams";
const NOT_KEPT = "hitl/bot: the review card was posted, but only a click on it will update it";
const STILL_KEPT = "hitl/bot: a finished review's card was updated, but it is still kept for a later update";
const DOWN_STORE: ReviewCardStorePort = { add: down, list: down, remove: down };

describe("showing a decision on its review cards", () => {
  it("replaces every card posted for the gate, a notification sent twice included, and leaves other gates' alone", async () => {
    const { edits, messages } = recordingEdits();
    const cards = reviewCardsOver(messages);
    await cards.keep(GATE, FIRST);
    await cards.keep(GATE, SECOND);
    await cards.keep(gateOf("run-1", "review-2"), postedMessage("message-3"));
    await cards.showDecision(DECISION);
    expect(edits).toEqual([FIRST, SECOND].map((message) => ({ message, activity: cardMessageOf(DECISION) })));
  });

  it("edits a clicked card once, as the click names it: its conversation id also carries the thread", async () => {
    const { edits, messages } = recordingEdits();
    const cards = reviewCardsOver(messages);
    await cards.keep(GATE, FIRST);
    await cards.keep(GATE, SECOND);
    const clicked = postedMessage("message-1", "19:sales;messageid=message-1");
    await cards.showDecision(DECISION, clicked);
    expect(edits.map((e) => e.message)).toEqual([clicked, SECOND]);
  });

  it("a gate opened again by a reroute keeps its earlier card's outcome, though the earlier edit is still under way", async () => {
    const edited: string[] = [];
    const held = Promise.withResolvers<void>();
    const cards = reviewCardsOver({ editMessage: async ({ messageId }) => { edited.push(messageId); if (messageId === "message-1") await held.promise; return ok(undefined); } });
    await cards.keep(GATE, FIRST);
    const reroute = cards.showDecision({ ...DECISION, action: { kind: "reroute", targetNodeId: GATE.nodeId, reason: "again" } });
    await Bun.sleep(0);
    await cards.keep(GATE, SECOND);
    await cards.showDecision(DECISION);
    held.resolve();
    await reroute;
    expect(edited).toEqual(["message-1", "message-2"]);
  });

  it.each<[HumanAction, string]>([
    [{ kind: "approve" }, "Approved by Alice."],
    [{ kind: "approve-with-edit", newOutput: { secret: "x" } }, "Approved with an edited output by Alice."],
    [{ kind: "reject", reason: "no" }, "Rejected by Alice."],
    [{ kind: "reroute", targetNodeId: "draft" as NodeId, reason: "again" }, "Sent back to node `draft` by Alice."],
  ])("says what was decided and by whom: %o", (action, outcome) => {
    const card = JSON.stringify(buildDecidedCard({ ...GATE, action, by: "Alice" }));
    expect(card).toContain(JSON.stringify(outcome));
    expect(card).not.toContain("secret");
  });

  it("keeps a card whose edit failed, so the next pass changes it, and forgets the ones that succeeded", async () => {
    const { logger, warnings } = warningLogger();
    const redis = createMemoryRedis();
    const store = createRedisReviewCardStore(redis.port, tenantOf("tenant-a"), { ttlSec: 600 });
    let failFirst = true;
    const edited: PostedMessage[] = [];
    const messages: MessageEditPort = {
      editMessage: async (message: PostedMessage) => {
        edited.push(message);
        if (failFirst && message.messageId === FIRST.messageId) {
          failFirst = false;
          return err({ kind: "notification-failed", operation: "bot edit HTTP 429" });
        }
        return ok(undefined);
      },
    };
    const cards = createReviewCards({ store, messages, logger });
    await cards.keep(GATE, FIRST);
    await cards.keep(GATE, SECOND);
    await cards.showDecision(DECISION);
    expect(edited).toEqual([FIRST, SECOND]);
    expect(warnings).toEqual([{ message: STILL_OPEN, data: { ...GATE, cause: expect.stringContaining("429") } }]);
    expect(await store.list(GATE)).toEqual(ok([FIRST]));

    await cards.showDecision(DECISION);
    expect(edited).toEqual([FIRST, SECOND, FIRST]);
    expect(await store.list(GATE)).toEqual(ok([]));
  });

  it("logs a card it changed but could not forget, and keeps it for a later update", async () => {
    const { logger, warnings } = warningLogger();
    const { edits, messages } = recordingEdits();
    const store = { ...createRedisReviewCardStore(createMemoryRedis().port, tenantOf("tenant-a"), { ttlSec: 600 }), remove: down };
    const cards = createReviewCards({ store, messages, logger });
    await cards.keep(GATE, FIRST);
    await cards.showDecision(DECISION);
    expect(edits.map((edit) => edit.message)).toEqual([FIRST]);
    expect(warnings).toEqual([{ message: STILL_KEPT, data: { ...GATE, cause: expect.stringContaining("test") } }]);
    expect(await store.list(GATE)).toEqual(ok([FIRST]));
  });

  it("logs each card it could not change, and still changes the others", async () => {
    const { logger, warnings } = warningLogger();
    const edited: PostedMessage[] = [];
    const cards = reviewCardsOver({ editMessage: async (message) => { edited.push(message); return message.messageId === FIRST.messageId ? err({ kind: "notification-failed", operation: "bot edit HTTP 404" }) : ok(undefined); } }, { logger });
    await cards.keep(GATE, FIRST);
    await cards.keep(GATE, SECOND);
    await cards.showDecision(DECISION);
    expect(edited).toEqual([FIRST, SECOND]);
    expect(warnings).toEqual([{ message: STILL_OPEN, data: { ...GATE, cause: expect.stringContaining("bot edit HTTP 404") } }]);
  });

  it("says so when it knows no card to change", async () => {
    const { logger, warnings } = warningLogger();
    await reviewCardsOver(undefined, { logger }).showDecision(DECISION);
    expect(warnings).toEqual([{ message: "hitl/bot: no review card is known to show the outcome on", data: GATE }]);
  });

  it("replaces every card of a review that closed undecided, without its buttons, and leaves none to be changed again", async () => {
    const { edits, messages } = recordingEdits();
    const { logger, warnings } = warningLogger();
    const cards = reviewCardsOver(messages, { logger });
    await cards.keep(GATE, FIRST);
    await cards.keep(GATE, SECOND);
    await cards.showExpired(GATE);
    expect(edits.map((e) => e.message)).toEqual([FIRST, SECOND]);
    for (const { activity } of edits) {
      const shown = JSON.stringify(activity);
      expect(shown).toContain("Nobody decided it in time");
      expect(shown).not.toContain("Action.");
    }
    expect(warnings).toEqual([]);
    await cards.showExpired(GATE);
    expect(warnings.map((w) => w.message)).toEqual(["hitl/bot: no review card is known to show the outcome on"]);
  });

  it("finishes a click on the cards its handler left, once, and says nothing when it left none", async () => {
    const { logger, warnings } = warningLogger();
    const { edits, messages } = recordingEdits();
    const cards = reviewCardsOver(messages, { logger });
    await cards.keep(GATE, FIRST);
    await cards.keep(GATE, SECOND);
    await cards.finishClick(DECISION);
    await cards.finishClick(DECISION);
    expect(edits).toEqual([FIRST, SECOND].map((message) => ({ message, activity: cardMessageOf(DECISION) })));
    expect(warnings).toEqual([]);
  });

  it("logs a click it could not finish", async () => {
    const { logger, warnings } = warningLogger();
    await createReviewCards({ store: DOWN_STORE, messages: recordingEdits().messages, logger }).finishClick(DECISION);
    expect(warnings).toEqual([{ message: STILL_OPEN, data: { ...GATE, cause: expect.stringContaining("test") } }]);
  });

  it("changes the clicked card even when the kept ones cannot be read, and logs that", async () => {
    const { logger, warnings } = warningLogger();
    const { edits, messages } = recordingEdits();
    const cards = createReviewCards({ store: DOWN_STORE, messages, logger });
    await cards.showDecision(DECISION, FIRST);
    expect(edits.map((e) => e.message)).toEqual([FIRST]);
    expect(warnings).toEqual([{ message: STILL_OPEN, data: { ...GATE, cause: expect.stringContaining("test") } }]);
  });

  it("logs a posted card it could not keep: Teams named no message, or the store failed", async () => {
    const { logger, warnings } = warningLogger();
    const cards = createReviewCards({ store: DOWN_STORE, messages: recordingEdits().messages, logger });
    await cards.keep(GATE, undefined);
    await cards.keep(GATE, FIRST);
    expect(warnings).toEqual([
      { message: NOT_KEPT, data: { ...GATE, cause: "Teams named no message" } },
      { message: NOT_KEPT, data: { ...GATE, cause: expect.stringContaining("test") } },
    ]);
  });
});
