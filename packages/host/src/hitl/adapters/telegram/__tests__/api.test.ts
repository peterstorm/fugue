/** The Bot API client: what it sends, how it reads each answer, and that the token leaves it only towards Telegram. */

import { describe, expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import { parseTelegramBotToken } from "../../../../domain/telegram-settings.js";
import { parseTelegramChatId, parseTelegramMessageId } from "../../../../domain/telegram-id.js";
import { unwrap } from "../../../__tests__/fixtures/identity-generators.js";
import { parseTelegramPressId } from "../../../types.js";
import { createTelegramApi, describeTelegramFailure } from "../api.js";

const SECRET = "AAsecretsecret";
const CHAT = unwrap(parseTelegramChatId(42));
const MESSAGE = unwrap(parseTelegramMessageId(7));
const TEXT = { text: "Hi", entities: [{ type: "bold", offset: 0, length: 2 }] } as const;
const NEVER = new AbortController().signal;

/** Telegram answering each call with the next of `answers`; the last one repeats. */
const telegram = (...answers: readonly (Response | Error)[]) => {
  const calls: { readonly url: string; readonly body: unknown }[] = [];
  const waits: number[] = [];
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const answer = answers[Math.min(calls.length, answers.length) - 1];
    if (answer === undefined || answer instanceof Error) throw answer;
    return answer.clone();
  };
  const api = createTelegramApi({ token: unwrap(parseTelegramBotToken(`1:${SECRET}`)), sleep: async (ms) => { waits.push(ms); }, fetch: send });
  return { api, calls, waits };
};
const accepted = (result: unknown) => Response.json({ ok: true, result });
const refused = (status: number, description: string, parameters?: unknown) => Response.json({ ok: false, error_code: status, description, parameters }, { status });

describe("sending and editing", () => {
  it("sends plain text with its styling beside it, no link preview, and both buttons in one row", async () => {
    const { api, calls } = telegram(accepted({ message_id: 7 }));
    expect(await api.sendMessage(CHAT, TEXT, [{ text: "Yes", data: "y" }, { text: "No", data: "n" }])).toEqual(ok(MESSAGE));
    expect(calls).toEqual([{
      url: `https://api.telegram.org/bot1:${SECRET}/sendMessage`,
      body: {
        chat_id: 42, text: "Hi", entities: TEXT.entities, link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "y" }, { text: "No", callback_data: "n" }]] },
      },
    }]);
  });

  it("a message posted under no readable id is still posted", async () => {
    expect(await telegram(accepted(true)).api.sendMessage(CHAT, TEXT, [])).toEqual(ok(undefined));
  });

  it("an edit takes the buttons away, and one that changes nothing is a success", async () => {
    const { api, calls } = telegram(refused(400, "Bad Request: message is not modified: specified new message content is the same"));
    expect(await api.editMessage(CHAT, MESSAGE, TEXT)).toEqual(ok(undefined));
    expect(calls[0]?.body).toMatchObject({ message_id: 7, reply_markup: { inline_keyboard: [] } });
  });

  it("an edit refused for any other reason is an error", async () => {
    const { api } = telegram(refused(400, "Bad Request: message to edit not found"));
    expect(await api.editMessage(CHAT, MESSAGE, TEXT)).toMatchObject({ ok: false, error: { kind: "refused", description: "Bad Request: message to edit not found" } });
  });

  it("waits out one short rate limit; a second one, or a long one, is the caller's", async () => {
    const short = telegram(refused(429, "Too Many Requests", { retry_after: 3 }), accepted({ message_id: 7 }));
    expect(await short.api.sendMessage(CHAT, TEXT, [])).toEqual(ok(MESSAGE));
    expect(short.waits).toEqual([3000]);

    const twice = telegram(refused(429, "Too Many Requests", { retry_after: 3 }));
    expect((await twice.api.sendMessage(CHAT, TEXT, [])).ok).toBe(false);
    expect(twice.calls).toHaveLength(2);

    const long = telegram(refused(429, "Too Many Requests", { retry_after: 11 }));
    expect(await long.api.sendMessage(CHAT, TEXT, [])).toMatchObject({ error: { kind: "refused", retryAfter: 11_000 } });
    expect(long.calls).toHaveLength(1);
  });

  it("does not send again after no answer: the message may have arrived", async () => {
    const { api, calls } = telegram(new Error("gone"));
    expect((await api.sendMessage(CHAT, TEXT, [])).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

it("answers a press, as an alert when it must be read", async () => {
  const { api, calls } = telegram(accepted(true));
  const press = unwrap(parseTelegramPressId("99"));
  await api.answerPress(press, "No.", "alert");
  await api.answerPress(press, "Yes.", "passing");
  expect(calls.map(({ body }) => body)).toEqual([
    { callback_query_id: "99", text: "No.", show_alert: true },
    { callback_query_id: "99", text: "Yes.", show_alert: false },
  ]);
});

describe("getUpdates", () => {
  it("asks for button presses only, from the given update on", async () => {
    const { api, calls } = telegram(accepted([{ update_id: 5, callback_query: { id: "1" } }, { update_id: 6 }]));
    expect(await api.getUpdates(undefined, NEVER)).toEqual(ok([{ updateId: 5, press: { id: "1" } }, { updateId: 6, press: undefined }]));
    await api.getUpdates(7, NEVER);
    expect(calls[0]?.body).toEqual({ limit: 10, timeout: 25, allowed_updates: ["callback_query"] });
    expect(calls[1]?.body).toMatchObject({ offset: 7 });
  });

  it("ends at once when it is told to stop", async () => {
    const openPoll = (_url: string, { signal }: RequestInit) =>
      new Promise<Response>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason)); });
    const stopping = new AbortController();
    const polling = createTelegramApi({ token: unwrap(parseTelegramBotToken(`1:${SECRET}`)), fetch: openPoll }).getUpdates(undefined, stopping.signal);
    stopping.abort();
    expect(await polling).toMatchObject({ ok: false, error: { kind: "unreachable" } });
  });
});

describe("a failure", () => {
  const url = `https://api.telegram.org/bot1:${SECRET}/x`;
  const leaky = (extra: object = {}): Error => Object.assign(new Error(`Unable to connect to ${url}`), { path: url }, extra);
  it.each<[string, Response | Error, string]>([
    ["a network fault that names the URL", leaky(), "Telegram did not answer (Error)"],
    ["one with a code", leaky({ code: "ConnectionRefused" }), "Telegram did not answer (ConnectionRefused)"],
    ["a code that is no code", leaky({ code: url }), "Telegram did not answer (Error)"],
    ["a gateway's HTML", new Response("<html>", { status: 502 }), "Telegram's answer could not be read (HTTP 502)"],
    ["an answer of another shape", Response.json({ hello: 1 }), "Telegram's answer could not be read (HTTP 200)"],
    ["a refusal", refused(401, "Unauthorized"), "Telegram refused: HTTP 401, Unauthorized"],
  ])("%s says what happened, never the token", async (_what, answer, said) => {
    const got = await telegram(answer).api.getUpdates(undefined, NEVER);
    if (got.ok) throw new Error("expected a failure");
    expect(describeTelegramFailure(got.error)).toBe(said);
    expect(JSON.stringify(got)).not.toContain(SECRET);
  });
});
