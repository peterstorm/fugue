/** Reviews in Telegram as configured (ADR-0138): one bot, where each team's reviews go, and who may decide them. Pure. */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { canonicalTeam } from "./auth.js";
import type { Team } from "./auth.js";
import { nonEmpty } from "./primitives.js";
import type { Brand, NonEmptyArray } from "./primitives.js";
import { parseTelegramChatId, parseTelegramUserId } from "./telegram-id.js";
import type { TelegramChatId, TelegramUserId } from "./telegram-id.js";

/** SECRET: whoever holds it is the bot. It is part of every request's URL. */
export type TelegramBotToken = Brand<string, "TelegramBotToken">;
/** At least one team, each with its one chat; built only by `parseTelegramChats`. */
export type TelegramChats = Brand<ReadonlyMap<Team, TelegramChatId>, "TelegramChats">;
/** At least one person, each with at least one team; built only by `parseTelegramApprovers`. */
export type TelegramApprovers = Brand<ReadonlyMap<TelegramUserId, NonEmptyArray<Team>>, "TelegramApprovers">;

export type TelegramSettings = Readonly<{ token: TelegramBotToken; chats: TelegramChats; approvers: TelegramApprovers }>;

export const parseTelegramBotToken = (raw: string): Result<TelegramBotToken, string> =>
  /^\d+:[A-Za-z0-9_-]+$/.test(raw) ? ok(raw as TelegramBotToken) : err("must be the token BotFather gave, <digits>:<letters, digits, _ and ->");

/** Every entry parsed, or every entry's refusal; `twice` when two keys are one. */
const mapOf = <K, V>(entries: readonly Result<readonly [K, V], string>[], empty: string, twice: string): Result<ReadonlyMap<K, V>, string> => {
  if (entries.length === 0) return err(empty);
  const refused = entries.flatMap((entry) => (entry.ok ? [] : [entry.error]));
  if (refused.length > 0) return err(refused.join("; "));
  const parsed = new Map(entries.flatMap((entry) => (entry.ok ? [entry.value] : [])));
  return parsed.size === entries.length ? ok(parsed) : err(twice);
};

const parseChat = ([name, id]: readonly [string, number]): Result<readonly [Team, TelegramChatId], string> => {
  const team = canonicalTeam(name);
  if (team === "") return err("a team's name must not be blank");
  const chat = parseTelegramChatId(id);
  return chat.ok ? ok([team, chat.value]) : err(`'${name}' must have a chat's numeric id`);
};

export const parseTelegramChats = (raw: Readonly<Record<string, number>>): Result<TelegramChats, string> => {
  const chats = mapOf(Object.entries(raw).map(parseChat), "must name at least one team", "names one team twice, in different letter case");
  return chats.ok ? ok(chats.value as TelegramChats) : chats;
};

const parseApprover = ([key, names]: readonly [string, readonly string[]]): Result<readonly [TelegramUserId, NonEmptyArray<Team>], string> => {
  // Only the digits themselves: `Number` would also read "", " 7" and "1e3" as ids.
  const user = parseTelegramUserId(/^[1-9]\d*$/.test(key) ? Number(key) : undefined);
  if (!user.ok) return err(`'${key}' is not a Telegram user's numeric id`);
  const teams = nonEmpty(names.map(canonicalTeam));
  return teams === undefined || teams.some((team) => team === "") ? err(`'${key}' must name at least one team, and no blank one`) : ok([user.value, teams]);
};

export const parseTelegramApprovers = (raw: Readonly<Record<string, readonly string[]>>): Result<TelegramApprovers, string> => {
  const approvers = mapOf(Object.entries(raw).map(parseApprover), "must name at least one person", "names one person twice");
  return approvers.ok ? ok(approvers.value as TelegramApprovers) : approvers;
};

export type TelegramFields = Readonly<{
  HITL_TELEGRAM_BOT_TOKEN?: TelegramBotToken | undefined;
  HITL_TELEGRAM_CHATS?: TelegramChats | undefined;
  HITL_TELEGRAM_APPROVERS?: TelegramApprovers | undefined;
  BOT_APP_ID?: string | undefined;
  TEAMS_WEBHOOK_URL?: string | undefined;
  TENANT_ID?: string | undefined;
}>;

type TelegramIssue = Readonly<{ field: "HITL_TELEGRAM_BOT_TOKEN" | "HITL_TELEGRAM_CHATS" | "HITL_TELEGRAM_APPROVERS"; message: string }>;

export const TELEGRAM_NEEDS_ONE_TENANT: TelegramIssue = {
  field: "HITL_TELEGRAM_BOT_TOKEN",
  message: "reviews in Telegram work on a single-tenant host only: one bot's button presses reach one host, not each tenant's worker (ADR-0138)",
};

const required = (field: TelegramIssue["field"], value: unknown): readonly TelegramIssue[] =>
  value === undefined ? [{ field, message: "Required for reviews in Telegram: HITL_TELEGRAM_BOT_TOKEN, HITL_TELEGRAM_CHATS and HITL_TELEGRAM_APPROVERS are set together" }] : [];

/** `undefined` when none of the three is set; a part of them, or a second place for reviews, refuses the boot. */
export const telegramSettingsOf = (fields: TelegramFields): Result<TelegramSettings | undefined, readonly TelegramIssue[]> => {
  const { HITL_TELEGRAM_BOT_TOKEN: token, HITL_TELEGRAM_CHATS: chats, HITL_TELEGRAM_APPROVERS: approvers } = fields;
  if (token === undefined && chats === undefined && approvers === undefined) return ok(undefined);
  if (token === undefined || chats === undefined || approvers === undefined) {
    return err([
      ...required("HITL_TELEGRAM_BOT_TOKEN", token),
      ...required("HITL_TELEGRAM_CHATS", chats),
      ...required("HITL_TELEGRAM_APPROVERS", approvers),
    ]);
  }
  if (fields.TENANT_ID !== undefined) return err([TELEGRAM_NEEDS_ONE_TENANT]);
  return fields.BOT_APP_ID === undefined && fields.TEAMS_WEBHOOK_URL === undefined
    ? ok({ token, chats, approvers })
    : err([{ field: "HITL_TELEGRAM_BOT_TOKEN", message: "Must not be set together with BOT_APP_ID or TEAMS_WEBHOOK_URL: a host asks for its reviews in one place" }]);
};
