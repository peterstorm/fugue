/** Recording Bot Framework and webhook transports, and a fake Bot Framework token verifier. */

import { err, ok } from "@fuguejs/framework";
import { parseTeamsMessageId } from "../../../hitl/adapters/bot/ports.js";
import type {
  BotConnectorPort,
  ConversationReference,
  MessageEditPort,
  PostedMessage,
  VerifyBotToken,
} from "../../../hitl/adapters/bot/ports.js";
import type { WebhookHttp } from "../../../hitl/adapters/webhook-notifier.js";
import { unwrap } from "./parse.js";

export type RecordingBotConnector = BotConnectorPort & MessageEditPort & {
  readonly edited: readonly { readonly message: PostedMessage; readonly activity: unknown }[];
  readonly sent: readonly { readonly ref: ConversationReference; readonly activity: unknown; readonly message: PostedMessage }[];
};

/** Names each message it posts, as Teams does, counting from message-1 */
export const createRecordingBotConnector = (): RecordingBotConnector => {
  const sent: { readonly ref: ConversationReference; readonly activity: unknown; readonly message: PostedMessage }[] = [];
  const edited: { readonly message: PostedMessage; readonly activity: unknown }[] = [];
  return {
    sent,
    edited,
    editMessage: async (message, activity) => {
      edited.push({ message, activity });
      return ok(undefined);
    },
    sendToConversation: async (ref, activity) => {
      const { serviceUrl, conversationId } = ref;
      const message = { serviceUrl, conversationId, messageId: unwrap(parseTeamsMessageId(`message-${sent.length + 1}`), "a message id") };
      sent.push({ ref, activity, message });
      return ok(message);
    },
  };
};

export type RecordingWebhookHttp = WebhookHttp & {
  readonly posted: readonly { readonly url: string; readonly body: unknown }[];
};

const parseJsonOrText = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export const createRecordingWebhookHttp = (status = 200): RecordingWebhookHttp => {
  const posted: { readonly url: string; readonly body: unknown }[] = [];
  return {
    posted,
    post: async (url, jsonBody) => {
      posted.push({ url, body: parseJsonOrText(jsonBody) });
      return { status };
    },
  };
};

/** Accepts exactly `Bearer <acceptedToken>`; anything else is an invalid Bot Framework token. */
export const createFakeVerifyBotToken = (acceptedToken: string): VerifyBotToken => async (authHeader) =>
  authHeader === `Bearer ${acceptedToken}` ? ok(undefined) : err({ kind: "invalid", reason: "not the accepted bot token" });
