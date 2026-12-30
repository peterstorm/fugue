/** Reviews in Telegram as configured (ADR-0138): what each setting accepts, and that a part of them never boots. */

import { describe, expect, it } from "bun:test";
import { parseTelegramUserId } from "../telegram-id.js";
import { parseTelegramApprovers, parseTelegramBotToken, parseTelegramChats, telegramSettingsOf } from "../telegram-settings.js";
import { unwrap } from "./fixtures.js";

const TOKEN = unwrap(parseTelegramBotToken("123456:AA-bb_cc"));
const CHATS = unwrap(parseTelegramChats({ sales: 42 }));
const APPROVERS = unwrap(parseTelegramApprovers({ "7": ["sales"] }));
const ALL = { HITL_TELEGRAM_BOT_TOKEN: TOKEN, HITL_TELEGRAM_CHATS: CHATS, HITL_TELEGRAM_APPROVERS: APPROVERS };

describe("each setting", () => {
  it.each(["", "abc", "123456", "123456:", ":AAbb", "123456:AA/bb", "bot123456:AAbb", " 123456:AAbb"])("%p is no bot token, and is not echoed", (raw) => {
    const parsed = parseTelegramBotToken(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok && raw !== "" && raw !== ":AAbb") expect(parsed.error).not.toContain(raw);
  });

  it("maps teams in canonical form to chats, a group's negative id included", () => {
    expect([...unwrap(parseTelegramChats({ " Sales ": -1001234567890, ops: 42 }))] as unknown).toEqual([["sales", -1001234567890], ["ops", 42]]);
  });

  it.each<[Record<string, number>, string]>([
    [{}, "at least one team"],
    [{ " ": 1 }, "must not be blank"],
    [{ sales: 0 }, "'sales' must have a chat's numeric id"],
    [{ sales: 1.5 }, "'sales' must have a chat's numeric id"],
    [{ sales: 1, Sales: 2 }, "names one team twice"],
  ])("refuses the chats %p", (raw, why) => {
    const parsed = parseTelegramChats(raw);
    expect(parsed.ok ? undefined : parsed.error).toContain(why);
  });

  it.each<[Record<string, string[]>, string]>([
    [{}, "at least one person"],
    [{ peter: ["sales"] }, "'peter' is not a Telegram user's numeric id"],
    [{ "": ["sales"] }, "is not a Telegram user's numeric id"],
    [{ "1e3": ["sales"] }, "is not a Telegram user's numeric id"],
    [{ "-5": ["sales"] }, "is not a Telegram user's numeric id"],
    [{ "99999999999999999999": ["sales"] }, "is not a Telegram user's numeric id"],
    [{ "7": [] }, "'7' must name at least one team"],
    [{ "7": ["sales", " "] }, "no blank one"],
  ])("refuses the approvers %p", (raw, why) => {
    const parsed = parseTelegramApprovers(raw);
    expect(parsed.ok ? undefined : parsed.error).toContain(why);
  });
});

describe("telegramSettingsOf", () => {
  it("is the three together, or nothing", () => {
    expect(telegramSettingsOf(ALL)).toEqual({ ok: true, value: { token: TOKEN, chats: CHATS, approvers: APPROVERS } });
    expect(telegramSettingsOf({ BOT_APP_ID: "x", TENANT_ID: "acme" })).toEqual({ ok: true, value: undefined });
  });

  it.each([
    [["HITL_TELEGRAM_BOT_TOKEN"]],
    [["HITL_TELEGRAM_CHATS"]],
    [["HITL_TELEGRAM_APPROVERS"]],
    [["HITL_TELEGRAM_CHATS", "HITL_TELEGRAM_APPROVERS"]],
  ] as const)("without %p, names each one missing", (missing) => {
    const settings = telegramSettingsOf({ ...ALL, ...Object.fromEntries(missing.map((field) => [field, undefined])) });
    expect(settings.ok ? [] : settings.error.map(({ field }) => field)).toEqual([...missing]);
  });

  it.each([
    [{ BOT_APP_ID: "app" }, "asks for its reviews in one place"],
    [{ TEAMS_WEBHOOK_URL: "https://hook.example" }, "asks for its reviews in one place"],
    [{ TENANT_ID: "acme" }, "single-tenant host only"],
  ])("refuses it beside %p", (beside, why) => {
    const settings = telegramSettingsOf({ ...ALL, ...beside });
    expect(settings.ok ? "" : settings.error.map(({ message }) => message).join()).toContain(why);
  });
});

it("a user id is a positive whole number, never text", () => {
  for (const raw of ["7", 0, -7, 1.5, NaN, null, undefined]) expect(parseTelegramUserId(raw).ok).toBe(false);
});
