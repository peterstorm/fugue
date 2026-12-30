#!/usr/bin/env bun
/**
 * Live check of reviews in Telegram (ADR-0138), over real host processes and a real Redis.
 *
 *   bun examples/hitl-smoke/verify-telegram.ts
 *
 * Without settings it runs against a Telegram of its own (`local-telegram.ts`):
 * two hosts share one bot, somebody unlisted presses, a listed user approves, the
 * host that receives the presses stops, and a listed user rejects at the other.
 *
 * With HITL_TELEGRAM_BOT_TOKEN, HITL_TELEGRAM_CHATS and HITL_TELEGRAM_APPROVERS set
 * (team: demo) it asks for one review in the real Telegram, and waits for you to press.
 *
 * REDIS_URL defaults to redis://127.0.0.1:6379/15 and must name an empty database;
 * STOP_SIGNAL=SIGKILL kills the first host instead, which takes 90 seconds longer.
 */

import { startLocalTelegram } from "./local-telegram.js";
import type { LocalTelegram, ShownMessage } from "./local-telegram.js";
import { check, onEmptyRedis, settled, startHost, until } from "./smoke-host.js";
import type { Host } from "./smoke-host.js";

const LISTED = 7;
const UNLISTED = 9;
const CHAT = -100;
const FIRST_PORT = Number(process.env["PORT"] ?? 3610);
const STOP_SIGNAL = process.env["STOP_SIGNAL"] === "SIGKILL" ? "SIGKILL" : "SIGTERM";

/** A review of its own run, posted and parked. */
const reviewOn = async (host: Host, telegram: LocalTelegram): Promise<{ readonly id: string; readonly message: () => ShownMessage }> => {
  const { runId: id } = await host.startRun();
  const find = (): ShownMessage | undefined => telegram.messages().find(({ text }) => text.includes(id));
  await until("the review message", 20, find);
  await until("the run to park", 20, async () => (await host.run(id)).status === "suspended" || undefined);
  const message = (): ShownMessage => {
    const shown = find();
    if (shown === undefined) throw new Error(`no message names run ${id}`);
    return shown;
  };
  return { id, message };
};

const againstLocal = async (): Promise<void> => {
  const telegram = startLocalTelegram();
  const settings = {
    HITL_TELEGRAM_BOT_TOKEN: "123456:AAsmoke", HITL_TELEGRAM_CHATS: JSON.stringify({ demo: CHAT }),
    HITL_TELEGRAM_APPROVERS: JSON.stringify({ [LISTED]: ["demo"] }), SMOKE_TELEGRAM_URL: telegram.url,
  };
  const preload = [`${import.meta.dir}/telegram-to-local.ts`];
  const hosts: Host[] = [];
  try {
    const first = await startHost(FIRST_PORT, settings, preload);
    hosts.push(first);
    const second = await startHost(FIRST_PORT + 1, settings, preload);
    hosts.push(second);

    const approved = await reviewOn(second, telegram);
    check("the review is in its team's chat, with Approve and Reject", approved.message().chat === CHAT && approved.message().buttons.length === 2);
    telegram.press(UNLISTED, approved.message(), "Approve");
    await until("the refusal", 20, () => telegram.answers().at(-1));
    check("somebody unlisted is refused, and the run still waits", telegram.answers().at(-1) === "You are not authorized to act on this review." && (await second.run(approved.id)).status === "suspended");
    telegram.press(LISTED, approved.message(), "Approve");
    check("a listed user approves, and the run completes", (await settled(second, approved.id, 20)).status === "completed");
    await until("the message to close", 10, () => approved.message().buttons.length === 0 || undefined);
    check("the message names who approved, without buttons", approved.message().text.includes(`Approved by User ${LISTED}.`));

    const rejected = await reviewOn(second, telegram);
    await first.stop(STOP_SIGNAL);
    telegram.press(LISTED, rejected.message(), "Reject");
    const ended = await settled(second, rejected.id, STOP_SIGNAL === "SIGKILL" ? 120 : 20);
    check(`after ${STOP_SIGNAL} of the first host, the second receives the press and the run is rejected`, ended.error?.kind === "rejected");
    check("the two hosts never polled at once", telegram.conflicts() === 0);
  } finally {
    await Promise.all(hosts.map((host) => host.stop()));
    await telegram.stop();
  }
  const logs = (await Promise.all(hosts.map(({ log }) => Bun.file(log).text()))).join("\n");
  check("no log line holds the bot's token", !logs.includes("AAsmoke"));
};

const againstTelegram = async (settings: Readonly<Record<string, string>>): Promise<void> => {
  const host = await startHost(FIRST_PORT, settings, []);
  try {
    const { runId } = await host.startRun();
    console.log(`Run ${runId} asks for a review. Press Approve or Reject in Telegram within 5 minutes (host log: ${host.log}).`);
    const ended = await settled(host, runId, 300);
    const how = ended.error?.kind ?? ended.status;
    check(`the run ended as you decided (${how})`, how === "completed" || how === "rejected");
    console.log("The message should now name you, without buttons.");
    await Bun.sleep(2_000);
  } finally {
    await host.stop();
  }
};

await onEmptyRedis(() => {
  const { HITL_TELEGRAM_BOT_TOKEN, HITL_TELEGRAM_CHATS, HITL_TELEGRAM_APPROVERS } = process.env;
  return HITL_TELEGRAM_BOT_TOKEN === undefined
    ? againstLocal()
    : againstTelegram({ HITL_TELEGRAM_BOT_TOKEN, HITL_TELEGRAM_CHATS: HITL_TELEGRAM_CHATS ?? "", HITL_TELEGRAM_APPROVERS: HITL_TELEGRAM_APPROVERS ?? "" });
});
