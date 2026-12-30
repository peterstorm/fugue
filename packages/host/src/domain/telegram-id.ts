/** Telegram's own ids, as the Bot API sends them. Pure. */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { Brand } from "./primitives.js";

/** A person's numeric id. It never changes, unlike a username, so it is what an approval is authorized by. */
export type TelegramUserId = Brand<number, "TelegramUserId">;

/** A chat's numeric id: a person's own for a private chat, negative for a group. */
export type TelegramChatId = Brand<number, "TelegramChatId">;

/** A message's id, unique within its chat. */
export type TelegramMessageId = Brand<number, "TelegramMessageId">;

const wholeNumber = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw);

export const parseTelegramUserId = (raw: unknown): Result<TelegramUserId, "telegram-user-id-invalid"> =>
  wholeNumber(raw) && raw > 0 ? ok(raw as TelegramUserId) : err("telegram-user-id-invalid");

export const parseTelegramChatId = (raw: unknown): Result<TelegramChatId, "telegram-chat-id-invalid"> =>
  wholeNumber(raw) && raw !== 0 ? ok(raw as TelegramChatId) : err("telegram-chat-id-invalid");

export const parseTelegramMessageId = (raw: unknown): Result<TelegramMessageId, "telegram-message-id-invalid"> =>
  wholeNumber(raw) && raw > 0 ? ok(raw as TelegramMessageId) : err("telegram-message-id-invalid");
