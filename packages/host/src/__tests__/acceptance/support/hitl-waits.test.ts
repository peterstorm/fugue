/**
 * Self-test of awaitReview (hitl-waits.ts): it holds until the run is suspended
 * and its card is on every transport the world has, so a suite never clicks a
 * card that is still on its way.
 */

import { describe, expect, test } from "bun:test";
import type { ConversationReference } from "../../../hitl/adapters/bot/ports.js";
import { awaitReview } from "./hitl-waits.js";
import { createRecordingBotConnector, createRecordingWebhookHttp } from "./notifier-fakes.js";

const RUN = "run-1";
const CHANNEL: ConversationReference = { serviceUrl: "https://smba.trafficmanager.net/amer/", conversationId: "19:sales" };

/** A world whose run and transports each step moves on. */
const reviewWorld = () => {
  let status = "running";
  const bot = createRecordingBotConnector();
  const webhook = createRecordingWebhookHttp();
  return {
    bot,
    webhook,
    getRun: async () => ({ status: 200, json: { ok: true, data: { status } } }),
    steps: {
      suspend: async () => { status = "suspended"; },
      card: (runId = RUN) => bot.sendToConversation(CHANNEL, { runId }),
      webhook: (runId = RUN) => webhook.post("https://hooks.acceptance.test", JSON.stringify({ runId })),
    },
  };
};

/** Whether `waiting` is still pending after several polls. */
const stillWaits = async (waiting: Promise<void>): Promise<boolean> =>
  Promise.race([waiting.then(() => false), Bun.sleep(50).then(() => true)]);

describe("awaitReview", () => {
  test.each([
    ["the run's suspension", "suspend"],
    ["the Teams card", "card"],
    ["the webhook post", "webhook"],
  ] as const)("waits for %s when it is the last to come", async (_label, last) => {
    const world = reviewWorld();
    for (const step of ["suspend", "card", "webhook"] as const) if (step !== last) await world.steps[step]();
    const waiting = awaitReview(world, RUN);
    expect(await stillWaits(waiting)).toBe(true);
    await world.steps[last]();
    await waiting;
  });

  test("another run's card is not this run's", async () => {
    const world = reviewWorld();
    await world.steps.suspend();
    await world.steps.card("another");
    await world.steps.webhook();
    const waiting = awaitReview(world, RUN);
    expect(await stillWaits(waiting)).toBe(true);
    await world.steps.card();
    await waiting;
  });

  test("a world without a Teams channel waits for the webhook alone", async () => {
    const { bot: _none, ...world } = reviewWorld();
    await world.steps.suspend();
    const waiting = awaitReview(world, RUN);
    expect(await stillWaits(waiting)).toBe(true);
    await world.steps.webhook();
    await waiting;
  });
});
