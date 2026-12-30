/**
 * A Telegram for one bot, on localhost: the four Bot API methods the host calls,
 * with the two rules its polling relies on. An update is kept until a later one
 * is asked for, and a second open poll is refused with 409.
 */

import { z } from "zod";

const ButtonSchema = z.object({ text: z.string(), callback_data: z.string() });
const CallSchema = z.object({
  chat_id: z.number().optional(),
  message_id: z.number().optional(),
  text: z.string().optional(),
  reply_markup: z.object({ inline_keyboard: z.array(z.array(ButtonSchema)) }).optional(),
  offset: z.number().optional(),
  timeout: z.number().optional(),
});
type Call = z.output<typeof CallSchema>;

export interface ShownMessage {
  readonly id: number;
  readonly chat: number;
  readonly text: string;
  readonly buttons: readonly z.output<typeof ButtonSchema>[];
}

export interface LocalTelegram {
  readonly url: string;
  /** Every message as its readers see it now. */
  readonly messages: () => readonly ShownMessage[];
  /** What each press was answered with, in order. */
  readonly answers: () => readonly string[];
  /** Polls refused because another was open. */
  readonly conflicts: () => number;
  /** `user` presses the button of `message` whose label contains `label`. */
  readonly press: (user: number, message: ShownMessage, label: string) => void;
  readonly stop: () => Promise<void>;
}

const accepted = (result: unknown): Response => Response.json({ ok: true, result });
const refused = (status: number, description: string): Response => Response.json({ ok: false, error_code: status, description }, { status });

/** A bot's updates as Telegram keeps them, and the polls that fetch them. */
const createUpdates = () => {
  let held: readonly { readonly update_id: number; readonly callback_query: object }[] = [];
  let conflicts = 0;
  let polling = false;
  return {
    add: (update_id: number, callback_query: object): void => { held = [...held, { update_id, callback_query }]; },
    conflicts: () => conflicts,
    poll: async ({ offset = 0, timeout = 0 }: Call, gone: AbortSignal): Promise<Response> => {
      if (polling) {
        conflicts += 1;
        return refused(409, "Conflict: terminated by other getUpdates request");
      }
      polling = true;
      try {
        held = held.filter(({ update_id }) => update_id >= offset);
        for (const until = Date.now() + timeout * 1_000; held.length === 0 && Date.now() < until && !gone.aborted; ) await Bun.sleep(50);
        return accepted(held);
      } finally {
        polling = false;
      }
    },
  };
};

type Method = (call: Call, gone: AbortSignal) => Response | Promise<Response>;

const serve = (methods: Readonly<Record<string, Method>>) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch: async (request) => {
      const method = methods[new URL(request.url).pathname.split("/").at(-1) ?? ""];
      if (method === undefined) return refused(404, "Not Found");
      const call = CallSchema.safeParse(await request.json());
      return call.success ? method(call.data, request.signal) : refused(400, `Bad Request: ${call.error.message}`);
    },
  });

export const startLocalTelegram = (): LocalTelegram => {
  const messages = new Map<number, ShownMessage>();
  const answers: string[] = [];
  const updates = createUpdates();
  let sent = 0;
  let pressed = 0;

  const show = (id: number, { chat_id = 0, text = "", reply_markup }: Call): Response => {
    messages.set(id, { id, chat: chat_id, text, buttons: reply_markup?.inline_keyboard.flat() ?? [] });
    return accepted({ message_id: id });
  };
  const server = serve({
    sendMessage: (call) => show(++sent, call),
    editMessageText: (call) => show(call.message_id ?? 0, call),
    answerCallbackQuery: ({ text = "" }) => {
      answers.push(text);
      return accepted(true);
    },
    getUpdates: updates.poll,
  });

  return {
    url: server.url.origin,
    messages: () => [...messages.values()],
    answers: () => [...answers],
    conflicts: updates.conflicts,
    press: (user, { id, chat, buttons }, label) => {
      const button = buttons.find(({ text }) => text.includes(label));
      if (button === undefined) throw new Error(`message ${id} has no ${label} button`);
      pressed += 1;
      updates.add(pressed, {
        id: String(pressed),
        from: { id: user, is_bot: false, first_name: `User ${user}` },
        data: button.callback_data,
        message: { message_id: id, date: 0, chat: { id: chat, type: "group" } },
      });
    },
    stop: () => server.stop(true),
  };
};
