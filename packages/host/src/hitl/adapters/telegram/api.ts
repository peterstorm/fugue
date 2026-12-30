/**
 * The Bot API over `fetch`: the four methods a review needs (ADR-0138).
 *
 * The bot's token is part of every URL, and a runtime's own network error can
 * name the URL it failed on. So no such error leaves this module: only its name
 * or code does.
 */

import { z } from "zod";
import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { durationOfMs } from "../../../domain/duration.js";
import { parseTelegramMessageId } from "../../../domain/telegram-id.js";
import type { TelegramBotToken } from "../../../domain/telegram-settings.js";
import { isJsonObject } from "../../json-object.js";
import type { TelegramText } from "./message.js";
import type { TelegramApi, TelegramButton, TelegramFailure, TelegramUpdate } from "./ports.js";

const CALL_TIMEOUT_MS = 10_000;
/** How long Telegram holds a poll open when nothing happens. */
const POLL_SEC = 25;
/** The longest a send or an edit waits out a rate limit; past it the caller hears of it. */
const PATIENCE_MS = 10_000;
/** Few enough that a stopping host is never deep in a batch. */
const UPDATES_AT_ONCE = 10;

type Method = "sendMessage" | "editMessageText" | "answerCallbackQuery" | "getUpdates";

const AnswerSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    description: z.string(),
    parameters: z.object({ retry_after: z.number().nonnegative().optional() }).optional(),
  }),
]);

const UpdatesSchema = z.array(z.object({ update_id: z.number().int(), callback_query: z.unknown().optional() }));

/** A network fault's code, or its name. Never its message, which can hold the URL. */
const causeOf = (fault: unknown): string => {
  if (!(fault instanceof Error)) return "unknown fault";
  const code: unknown = "code" in fault ? fault.code : undefined;
  return typeof code === "string" && /^\w+$/.test(code) ? code : fault.name;
};

const answerOf = async (res: Response): Promise<Result<unknown, TelegramFailure>> => {
  const raw: unknown = await res.json().catch(() => undefined); // unread-failure: refused below as an answer that is no JSON
  const answer = AnswerSchema.safeParse(raw);
  if (!answer.success) return err({ kind: "unreadable", status: res.status });
  if (answer.data.ok) return ok(answer.data.result);
  const { description, parameters } = answer.data;
  const waitSec = parameters?.retry_after;
  return err({ kind: "refused", status: res.status, description, ...(waitSec === undefined ? {} : { retryAfter: durationOfMs(waitSec * 1000) }) });
};

export const describeTelegramFailure = (failure: TelegramFailure): string =>
  match(failure)
    .with({ kind: "unreachable" }, ({ cause }) => `Telegram did not answer (${cause})`)
    .with({ kind: "unreadable" }, ({ status }) => `Telegram's answer could not be read (HTTP ${status})`)
    .with({ kind: "refused" }, ({ status, description }) => `Telegram refused: HTTP ${status}, ${description}`)
    .exhaustive();

const bodyOf = ({ text, entities }: TelegramText) => ({ text, entities, link_preview_options: { is_disabled: true } });

const keyboardOf = (buttons: readonly TelegramButton[]) => ({
  reply_markup: { inline_keyboard: buttons.length === 0 ? [] : [buttons.map(({ text, data }) => ({ text, callback_data: data }))] },
});

const updatesOf = (result: unknown): Result<readonly TelegramUpdate[], TelegramFailure> => {
  const updates = UpdatesSchema.safeParse(result);
  return updates.success
    ? ok(updates.data.map(({ update_id, callback_query }) => ({ updateId: update_id, press: callback_query })))
    : err({ kind: "unreadable", status: 200 });
};

/** Telegram refuses an edit that changes nothing; the message then already says it. */
const saysSoAlready = (failure: TelegramFailure): boolean =>
  failure.kind === "refused" && failure.description.includes("message is not modified");

interface TelegramApiDeps {
  readonly token: TelegramBotToken;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

type Call = (method: Method, body: unknown, timeoutMs?: number, stop?: AbortSignal) => Promise<Result<unknown, TelegramFailure>>;

const callsWith = ({ token, fetch: send = fetch }: TelegramApiDeps): Call => async (method, body, timeoutMs = CALL_TIMEOUT_MS, stop) => {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const res = await send(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: stop === undefined ? deadline : AbortSignal.any([deadline, stop]),
    });
    return await answerOf(res);
  } catch (e) {
    return err({ kind: "unreachable", cause: causeOf(e) });
  }
};

export const createTelegramApi = (deps: TelegramApiDeps): TelegramApi => {
  const { sleep = Bun.sleep } = deps;
  const call = callsWith(deps);
  /** Waits out one short rate limit. Nothing else is tried again here: a send that timed out may have arrived. */
  const patiently = async (method: Method, body: unknown): Promise<Result<unknown, TelegramFailure>> => {
    const first = await call(method, body);
    if (first.ok || first.error.kind !== "refused" || first.error.retryAfter === undefined || first.error.retryAfter > PATIENCE_MS) return first;
    await sleep(first.error.retryAfter);
    return call(method, body);
  };
  return {
    sendMessage: async (chat, message, buttons) => {
      const sent = await patiently("sendMessage", { chat_id: chat, ...bodyOf(message), ...keyboardOf(buttons) });
      if (!sent.ok) return sent;
      const id = parseTelegramMessageId(isJsonObject(sent.value) ? sent.value.message_id : undefined);
      return ok(id.ok ? id.value : undefined); // unread-failure: the message is posted; its caller logs that it cannot be updated
    },
    editMessage: async (chat, message, text) => {
      const edited = await patiently("editMessageText", { chat_id: chat, message_id: message, ...bodyOf(text), ...keyboardOf([]) });
      return edited.ok || saysSoAlready(edited.error) ? ok(undefined) : edited;
    },
    answerPress: async (press, text, prominence) => {
      const answered = await call("answerCallbackQuery", { callback_query_id: press, text, show_alert: prominence === "alert" });
      return answered.ok ? ok(undefined) : answered;
    },
    getUpdates: async (from, stop) => {
      const got = await call(
        "getUpdates",
        { ...(from === undefined ? {} : { offset: from }), limit: UPDATES_AT_ONCE, timeout: POLL_SEC, allowed_updates: ["callback_query"] },
        POLL_SEC * 1000 + CALL_TIMEOUT_MS,
        stop,
      );
      return got.ok ? updatesOf(got.value) : got;
    },
  };
};
