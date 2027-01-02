/** Bot Framework connector: posts a proactive activity or edits one over `fetch` with the bot's own token. */

import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import type { ConversationReference, PostedMessage, TeamsMessageId } from "./ports.js";
import type { BotConnectorPort, BotConnectorError, MessageEditPort } from "./ports.js";
import { parseTeamsMessageId } from "./ports.js";
import { createBotTokenSource } from "./bot-token.js";
import type { BotSignIn } from "./bot-token.js";
import { isTrustedBotServiceUrl } from "./trusted-host.js";
import { logSafely, safeErrorMessage } from "./logging.js";
import type { TeamsBotLogger } from "./logging.js";

export interface BotConnectorConfig extends BotSignIn {
  /** Bounds token acquisition and activity writes; default 30000 ms. */
  readonly timeoutMs?: number;
  /** Defaults to `Date.now`. */
  readonly now?: () => number;
}

const CONNECTOR_SCOPE = "https://api.botframework.com/.default";
const DEFAULT_CONNECTOR_TIMEOUT_MS = 30_000;

const notificationFailed = (operation: string): BotConnectorError => ({ kind: "notification-failed", operation });

type Conversation = Pick<ConversationReference, "serviceUrl" | "conversationId">;

/** One write to a conversation: a new message, or an edit of the one named. */
type ActivityWrite = { readonly kind: "send" } | { readonly kind: "edit"; readonly messageId: TeamsMessageId };

const LABELS = {
  send: { refused: "hitl/bot: refusing proactive send to untrusted serviceUrl", failed: "hitl/bot: proactive send failed" },
  edit: { refused: "hitl/bot: refusing message edit at untrusted serviceUrl", failed: "hitl/bot: message edit failed" },
} as const;

export const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Throws on an id that is not well-formed text: `encodeURIComponent` refuses a lone surrogate. */
const requestLineOf = ({ serviceUrl, conversationId }: Conversation, write: ActivityWrite): { readonly method: "POST" | "PUT"; readonly url: string } => {
  const activities = `${serviceUrl.replace(/\/$/, "")}/v3/conversations/${encodeURIComponent(conversationId)}/activities`;
  return write.kind === "send"
    ? { method: "POST", url: activities }
    : { method: "PUT", url: `${activities}/${encodeURIComponent(write.messageId)}` };
};

const writeActivity = async (
  conversation: Conversation,
  write: ActivityWrite,
  activity: unknown,
  token: string,
  timeoutMs: number,
  logger?: TeamsBotLogger,
): Promise<Result<Response, BotConnectorError>> => {
  const { failed } = LABELS[write.kind];
  let res: Response;
  try {
    const { method, url } = requestLineOf(conversation, write);
    res = await fetch(url, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(activity),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (e) {
    logSafely(logger, "error", failed, { conversationId: conversation.conversationId, error: safeErrorMessage(e) });
    return err(notificationFailed(`bot ${write.kind}: ${safeErrorMessage(e)}`));
  }
  if (res.status < 200 || res.status >= 300) {
    logSafely(logger, "error", failed, { status: res.status, conversationId: conversation.conversationId });
    return err(notificationFailed(`bot ${write.kind} HTTP ${res.status}`));
  }
  return ok(res);
};

/** The message a send came to. Total: the message is posted whatever the answer says, so an unreadable one is no failure. */
const postedMessageOf = async ({ serviceUrl, conversationId }: Conversation, res: Response, logger?: TeamsBotLogger): Promise<PostedMessage | undefined> => {
  let answer: unknown;
  try {
    answer = await res.json();
  } catch (e) {
    logSafely(logger, "warn", "hitl/bot: the message was posted, but Teams' answer could not be read", { conversationId, error: safeErrorMessage(e) });
    return undefined;
  }
  const messageId = parseTeamsMessageId(isJsonObject(answer) ? answer.id : undefined);
  if (!messageId.ok) return undefined; // unread-failure: a malformed message id leaves the message posted without an id
  return { serviceUrl, conversationId, messageId: messageId.value };
};

const authorizedWrite = async (
  tokens: ReturnType<typeof createBotTokenSource>,
  conversation: Conversation,
  write: ActivityWrite,
  activity: unknown,
  timeoutMs: number,
  logger?: TeamsBotLogger,
): Promise<Result<Response, BotConnectorError>> => {
  // The only check of a click's or a kept card's serviceUrl; for a send, defence-in-depth behind the capture path's.
  if (!isTrustedBotServiceUrl(conversation.serviceUrl)) {
    logSafely(logger, "error", LABELS[write.kind].refused, { serviceUrl: conversation.serviceUrl });
    return err(notificationFailed(`bot ${write.kind}: untrusted serviceUrl '${conversation.serviceUrl}'`));
  }
  const tokenRes = await tokens.read();
  if (!tokenRes.ok) return err(notificationFailed(tokenRes.error.reason));
  return writeActivity(conversation, write, activity, tokenRes.value, timeoutMs, logger);
};

export const createBotConnector = (config: BotConnectorConfig, logger?: TeamsBotLogger): BotConnectorPort & MessageEditPort => {
  const timeoutMs = config.timeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS;
  const tokens = createBotTokenSource({ ...config, scope: CONNECTOR_SCOPE, timeoutMs }, logger);
  return {
    sendToConversation: async (ref, activity) => {
      const sent = await authorizedWrite(tokens, ref, { kind: "send" }, activity, timeoutMs, logger);
      return sent.ok ? ok(await postedMessageOf(ref, sent.value, logger)) : sent;
    },
    editMessage: async ({ messageId, ...conversation }, activity) => {
      const edited = await authorizedWrite(tokens, conversation, { kind: "edit", messageId }, activity, timeoutMs, logger);
      return edited.ok ? ok(undefined) : edited;
    },
  };
};
