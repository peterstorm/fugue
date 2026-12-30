import { describe, expect, it } from "bun:test";
import type { QueueBackend } from "@fuguejs/framework";
import { A_BOT } from "../../domain/__tests__/fixtures/bot-app-id.js";
import { parseTelegramApprovers, parseTelegramBotToken, parseTelegramChats } from "../../domain/telegram-settings.js";
import { unwrap } from "./fixtures/identity-generators.js";
import { closeHitlQueueBackend, createHitlQueueBackend } from "../queue-backend.js";
import type { HitlQueueConfig } from "../queue-backend.js";

const fakeBackend = (close: () => Promise<void> = async () => {}): QueueBackend =>
  ({ close }) as unknown as QueueBackend;

const configWith = (settings: Partial<HitlQueueConfig> = {}): HitlQueueConfig => ({
  REDIS_URL: "redis://queue", PORT: 8080, BOT_APP_ID: undefined, telegram: undefined, HITL_REVIEWS_VIA_API: false, ...settings,
});

const TRANSPORTS: Readonly<Record<string, Partial<HitlQueueConfig>>> = {
  "an app that asks for the reviews": { HITL_REVIEWS_VIA_API: true },
  "the Teams webhook": { TEAMS_WEBHOOK_URL: "https://hook.example.com/hook" },
  "the Teams bot": { BOT_APP_ID: A_BOT, BOT_APP_PASSWORD: "pw" },
  Telegram: {
    telegram: {
      token: unwrap(parseTelegramBotToken("1:AA")),
      chats: unwrap(parseTelegramChats({ sales: 42 })),
      approvers: unwrap(parseTelegramApprovers({ "7": ["sales"] })),
    },
  },
};

describe("HITL queue backend wiring", () => {
  it.each([
    ["no review transport is configured", {}],
    ["the bot has no credential, so its transport is off", { BOT_APP_ID: A_BOT }],
  ])("does not load BullMQ when %s", async (_why, settings) => {
    let loads = 0;
    const result = await createHitlQueueBackend(
      configWith(settings),
      { info: () => {} },
      async () => {
        loads += 1;
        return () => fakeBackend();
      },
    );
    expect(result).toBeUndefined();
    expect(loads).toBe(0);
  });

  for (const [transport, settings] of Object.entries(TRANSPORTS)) {
    it(`constructs one backend when ${transport} is configured`, async () => {
      const info: string[] = [];
      const urls: string[] = [];
      const backend = fakeBackend();
      const result = await createHitlQueueBackend(
        configWith(settings),
        { info: (message) => { info.push(message); } },
        async () => (url) => {
          urls.push(url);
          return backend;
        },
      );
      expect(result).toBe(backend);
      expect(urls).toEqual(["redis://queue"]);
      expect(info).toEqual(["HITL queue backend (BullMQ) constructed"]);
    });
  }

  it("closes a configured backend", async () => {
    let closes = 0;
    await closeHitlQueueBackend(fakeBackend(async () => { closes += 1; }), { error: () => {} });
    expect(closes).toBe(1);
  });

  it("logs and contains close failure", async () => {
    const errors: Array<{ readonly message: string; readonly data?: Record<string, unknown> | undefined }> = [];
    await expect(closeHitlQueueBackend(
      fakeBackend(async () => { throw new Error("redis close failed"); }),
      { error: (message, data) => { errors.push({ message, data }); } },
    )).resolves.toBeUndefined();
    expect(errors).toEqual([{
      message: "Failed to close HITL queue backend",
      data: { error: "redis close failed" },
    }]);
  });

  it("contains hostile close failures even when rendering and logging both throw", async () => {
    const hostile = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(hostile, "message", { get: () => { throw new Error("message trap"); } });
    Object.defineProperty(hostile, "toString", { value: () => { throw new Error("string trap"); } });

    await expect(closeHitlQueueBackend(
      fakeBackend(async () => { throw hostile; }),
      { error: () => { throw new Error("logger trap"); } },
    )).resolves.toBeUndefined();
  });
});
