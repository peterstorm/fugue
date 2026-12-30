/**
 * The review cards' wiring (#158), through the real composition: the notifier
 * and the bot's inbound handler share one record of the posted cards, kept for
 * as long as the run is.
 */

import { afterEach, expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import { createMemoryRedis } from "../adapters/__tests__/fixtures/memory-redis.js";
import { epochMsOf } from "../domain/duration.js";
import { reviewNotificationOf } from "../hitl/adapters/__tests__/fixtures/run-notifications.js";
import { buildHitlNotifier } from "../host.js";
import { fakeInfra, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";
import { A_BOT } from "../domain/__tests__/fixtures/bot-app-id.js";

const TOKEN_URL = "https://login.example/token";
const CHANNEL = "https://smba.trafficmanager.net/emea/v3/conversations/19%3Asales/activities";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

it.each(["the notifier", "the inbound handler"] as const)("the bot transport changes the card it posted once %s has the decision", async (shower) => {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push(`${init?.method} ${String(url)}`);
    return Response.json(String(url) === TOKEN_URL ? { access_token: "t", expires_in: 3600 } : { id: "message-1" });
  }) as typeof fetch;
  const redis = createMemoryRedis({ now: () => 0 });
  const config = makeConfig({ HITL_RUN_TTL_SEC: "900" });
  const wired = buildHitlNotifier(
    { kind: "bot-framework", appId: A_BOT, credential: { kind: "secret", secret: "secret" }, tokenUrl: TOKEN_URL },
    { config, sharedInfra: fakeInfra(redis.port), routedTenant: mkTenant("acme"), logger: testLogger() },
  );
  if (wired.kind !== "wired" || wired.inbound.kind !== "bot") throw new Error("the bot is configured");
  const { notifier, inbound: bot } = wired;
  await bot.conversations.claimTeamReference("sales", { serviceUrl: "https://smba.trafficmanager.net/emea/", conversationId: "19:sales" });

  const review = reviewNotificationOf();
  expect(await notifier.notify(review)).toEqual(ok(undefined));
  expect(redis.ttlSecOf("fugue:acme:hitl:bot:cards:run-1\x1freview")).toBe(900 + 86_400);
  const gate = { runId: review.runId, nodeId: review.nodeId };
  await (shower === "the notifier"
    ? notifier.showDecision?.({ ...gate, decision: { channel: "http", approver: { kind: "admin" }, action: { kind: "approve" }, decidedAtMs: epochMsOf(1) } })
    : bot.cards.showDecision({ ...gate, action: { kind: "approve" }, by: "Alice" }));

  expect(requests).toEqual([`POST ${TOKEN_URL}`, `POST ${CHANNEL}`, `PUT ${CHANNEL}/message-1`]);
});
