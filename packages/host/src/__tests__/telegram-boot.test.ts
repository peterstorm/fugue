/**
 * Reviews in Telegram through the real boot (ADR-0138): the host itself polls for
 * button presses, keeps what it posted for as long as the run, and stops polling
 * first when it shuts down.
 */

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { QueueBackend, WorkerHandle } from "@fuguejs/framework";
import { createMemoryRedis } from "../adapters/__tests__/fixtures/memory-redis.js";
import { markTeam } from "../domain/auth.js";
import { selectHitlNotifierTransport } from "../hitl/notifier-transport.js";
import { reviewNotificationOf } from "../hitl/adapters/__tests__/fixtures/run-notifications.js";
import { buildHitlNotifier, createHost } from "../host.js";
import { A_BOT } from "../domain/__tests__/fixtures/bot-app-id.js";
import { fakeGit, fakeInfra, fakeLoader, fakeRedis, makeConfig, mkTenant, testLogger } from "./fixtures/host-boot-fakes.js";

const TELEGRAM = { HITL_TELEGRAM_BOT_TOKEN: "1:AAsecret", HITL_TELEGRAM_CHATS: '{"sales": 42}', HITL_TELEGRAM_APPROVERS: '{"7": ["sales"]}' };

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** A Telegram without updates: a poll stays open until the host ends it. */
const quietTelegram = (events: string[]): void => {
  globalThis.fetch = (async (url: string, { signal }: RequestInit) => {
    const method = url.split("/").at(-1) ?? "";
    events.push(method);
    if (method !== "getUpdates") return Response.json({ ok: true, result: { message_id: 1 } });
    await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve()); });
    events.push("poll-ended");
    throw new DOMException("aborted", "AbortError");
  }) as unknown as typeof fetch;
};

const queueRecording = (events: string[]): QueueBackend => ({
  createQueue: () => ({ enqueue: async () => {}, drain: async () => {}, close: async () => {} }) as never,
  createWorker: () => {
    events.push("worker-started");
    return { onFailed() {}, onExhausted() {}, onError() {}, close: async () => { events.push("worker-closed"); } } as WorkerHandle;
  },
  close: async () => {},
});

it("polls once its worker runs, and on shutdown ends the poll before it drains", async () => {
  const events: string[] = [];
  quietTelegram(events);
  const socket = join(tmpdir(), `fugue-telegram-${crypto.randomUUID()}.sock`);
  const redis = fakeRedis();
  const logger = testLogger();
  const booted = await createHost({
    config: makeConfig(TELEGRAM),
    git: fakeGit(), loader: fakeLoader(), redis: redis.port, sharedInfra: fakeInfra(createMemoryRedis().port),
    logger, tenant: mkTenant("acme"), bind: { unix: socket }, queueBackend: queueRecording(events),
  });
  try {
    if (!booted.ok) throw new Error(JSON.stringify(booted.error));
    for (let i = 0; i < 200 && !events.includes("getUpdates"); i += 1) await Bun.sleep(5);
    await booted.value.shutdown();
    expect(events).toEqual(["worker-started", "getUpdates", "poll-ended", "worker-closed"]);
    expect(JSON.stringify(logger.logs)).not.toContain("AAsecret");
  } finally {
    rmSync(socket, { force: true });
  }
});

it.each([
  ["the Teams bot", { BOT_APP_ID: A_BOT, BOT_APP_PASSWORD: "pw" }, "(Bot Framework in-Teams transport)"],
  ["reviews that another app shows", { HITL_REVIEWS_VIA_API: "true" }, "(no transport: another app shows the reviews it reads at GET /reviews)"],
])("a host with %s says so, and polls nothing", async (_transport, env, said) => {
  const events: string[] = [];
  quietTelegram(events);
  const socket = join(tmpdir(), `fugue-bot-${crypto.randomUUID()}.sock`);
  const logger = testLogger();
  const booted = await createHost({
    config: makeConfig(env),
    git: fakeGit(), loader: fakeLoader(), redis: fakeRedis().port, sharedInfra: fakeInfra(createMemoryRedis().port),
    logger, tenant: mkTenant("acme"), bind: { unix: socket }, queueBackend: queueRecording(events),
  });
  try {
    if (!booted.ok) throw new Error(JSON.stringify(booted.error));
    await booted.value.shutdown();
    expect(events).toEqual(["worker-started", "worker-closed"]);
    expect(JSON.stringify(logger.logs)).toContain(`HITL durable run engine enabled ${said}`);
  } finally {
    rmSync(socket, { force: true });
  }
});

it("keeps a posted review's buttons and message for as long as its run, one day past the review", async () => {
  quietTelegram([]);
  const redis = createMemoryRedis({ now: () => 0 });
  const config = makeConfig({ ...TELEGRAM, HITL_RUN_TTL_SEC: "900" });
  const wired = buildHitlNotifier(selectHitlNotifierTransport(config), { config, sharedInfra: fakeInfra(redis.port), routedTenant: mkTenant("acme"), logger: testLogger() });
  if (wired.kind !== "wired") throw new Error("Telegram is configured");
  expect(await wired.notifier.notify(reviewNotificationOf({ ownerTeam: markTeam("sales") }))).toEqual(ok(undefined));
  expect(redis.keys()).toHaveLength(2);
  for (const key of redis.keys()) {
    expect(key).toStartWith("fugue:acme:hitl:telegram:");
    expect(redis.ttlSecOf(key)).toBe(900 + 86_400);
  }
});
