/**
 * Production BotConnector (ADR-0060): posts a proactive activity to the Bot
 * Framework connector service, or edits one it posted, over `fetch` with an
 * app-only client_credentials token, cached until shortly before expiry. The
 * bot's credential (`bot-credential.ts`) is never logged.
 */

import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { z } from "zod";
import type { BotCredential } from "../../../domain/bot-credential.js";
import type { HostError } from "../../../domain/host-error.js";
import { tokenRefusalOf } from "../../../domain/token-refusal.js";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { LogPort } from "../../../ports.js";
import { clientProofOf, describeUnusableCertificate } from "./bot-credential.js";
import { parseTeamsMessageId } from "./ports.js";
import type { BotConnectorPort, ConversationReference, MessageEditPort, PostedMessage, TeamsMessageId } from "./ports.js";
import { isJsonObject } from "../../json-object.js";
import { isTrustedBotServiceUrl } from "./trusted-host.js";

interface BotConnectorConfig {
  readonly appId: string;
  readonly credential: BotCredential;
  /**
   * Token endpoint. Default is the multi-tenant Bot Framework login. For a
   * single-tenant bot, pass `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`.
   */
  readonly tokenUrl?: string;
  /** OAuth scope for the connector token. Default `https://api.botframework.com/.default`. */
  readonly scope?: string;
  /** Defaults to `Date.now`. */
  readonly now?: () => number;
}

const DEFAULT_TOKEN_URL = "https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token";
const DEFAULT_SCOPE = "https://api.botframework.com/.default";

const tokenResponseSchema = z.object({
  access_token: z.string(),
  // A non-positive value would mint a permanently stale grant; a non-integer/Infinity a never-expiring one.
  expires_in: z.number().int().positive(),
});

type TokenResponse = z.infer<typeof tokenResponseSchema>;

type TokenGrant = { readonly token: string; readonly expiresAtMs: number };

type TokenRequest = {
  readonly tokenUrl: string;
  readonly scope: string;
  readonly appId: string;
  readonly credential: BotCredential;
};

/**
 * Refresh 60s early, capped at half the lifetime: a token with `expires_in < 60`
 * would otherwise be stale on write and refetched on every call.
 */
const grantFrom = (response: TokenResponse, nowMs: number): TokenGrant => {
  const skewSeconds = Math.min(60, response.expires_in / 2);
  return {
    token: response.access_token,
    expiresAtMs: nowMs + (response.expires_in - skewSeconds) * 1000,
  };
};

const notificationFailed = (operation: string): HostError => ({ kind: "notification-failed", operation });

/** The refusal's codes, which tell a certificate Entra does not know from an outage; empty when the answer names none. */
const refusalSuffixOf = async (res: Response): Promise<string> => {
  const body: unknown = await res.json().catch(() => undefined);
  const { error, errorCodes } = tokenRefusalOf(body);
  const codes = [...(error === undefined ? [] : [error]), ...errorCodes.map((code) => `AADSTS${code}`)];
  return codes.length === 0 ? "" : ` (${codes.join(", ")})`;
};

const fetchTokenResponse = async (request: TokenRequest, nowMs: number, logger?: LogPort): Promise<Result<TokenResponse, HostError>> => {
  const proof = await clientProofOf(request.credential, request, nowMs, logger);
  if (!proof.ok) return err(notificationFailed(`bot token: ${describeUnusableCertificate(proof.error)}`));
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: request.appId,
    ...proof.value,
    scope: request.scope,
  });
  let res: Response;
  try {
    res = await fetch(request.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (e) {
    return err(notificationFailed(`bot token fetch: ${safeErrorMessage(e)}`));
  }
  if (!res.ok) return err(notificationFailed(`bot token endpoint HTTP ${res.status}${await refusalSuffixOf(res)}`));
  let raw: unknown;
  try {
    // A malformed 200 body is `notification-failed`, not an `onHumanReview` hook
    // crash (which would burn the hook retry budget).
    raw = await res.json();
  } catch (e) {
    return err(notificationFailed(`bot token response not valid JSON: ${safeErrorMessage(e)}`));
  }
  const parsed = tokenResponseSchema.safeParse(raw);
  return parsed.success
    ? ok(parsed.data)
    : err(notificationFailed("bot token response missing access_token/expires_in"));
};

type Conversation = Pick<ConversationReference, "serviceUrl" | "conversationId">;

/** One write to a conversation: a new message, or an edit of the one named. */
type ActivityWrite = { readonly kind: "send" } | { readonly kind: "edit"; readonly messageId: TeamsMessageId };

const LABELS = {
  send: { refused: "hitl/bot: refusing proactive send to untrusted serviceUrl", failed: "hitl/bot: proactive send failed" },
  edit: { refused: "hitl/bot: refusing message edit at untrusted serviceUrl", failed: "hitl/bot: message edit failed" },
} as const;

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
  logger?: LogPort,
): Promise<Result<Response, HostError>> => {
  const { failed } = LABELS[write.kind];
  let res: Response;
  try {
    const { method, url } = requestLineOf(conversation, write);
    res = await fetch(url, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(activity),
    });
  } catch (e) {
    logger?.error?.(failed, {
      conversationId: conversation.conversationId,
      error: safeErrorMessage(e),
    });
    return err(notificationFailed(`bot ${write.kind}: ${safeErrorMessage(e)}`));
  }
  if (res.status < 200 || res.status >= 300) {
    logger?.error?.(failed, { status: res.status, conversationId: conversation.conversationId });
    return err(notificationFailed(`bot ${write.kind} HTTP ${res.status}`));
  }
  return ok(res);
};

/** The message a send came to. Total: the message is posted whatever the answer says, so an unreadable one is no failure. */
const postedMessageOf = async ({ serviceUrl, conversationId }: Conversation, res: Response, logger?: LogPort): Promise<PostedMessage | undefined> => {
  let answer: unknown;
  try {
    answer = await res.json();
  } catch (e) {
    logWithoutThrowing(logger, "warn", "hitl/bot: the message was posted, but Teams' answer could not be read", { conversationId, error: safeErrorMessage(e) });
    return undefined;
  }
  const messageId = parseTeamsMessageId(isJsonObject(answer) ? answer.id : undefined);
  return messageId.ok ? { serviceUrl, conversationId, messageId: messageId.value } : undefined;
};

export const createBotConnector = (config: BotConnectorConfig, logger?: LogPort): BotConnectorPort & MessageEditPort => {
  const request: TokenRequest = {
    tokenUrl: config.tokenUrl ?? DEFAULT_TOKEN_URL,
    scope: config.scope ?? DEFAULT_SCOPE,
    appId: config.appId,
    credential: config.credential,
  };
  const now = config.now ?? Date.now;

  let cached: TokenGrant | null = null;

  const getToken = async (): Promise<Result<string, HostError>> => {
    if (cached !== null && now() < cached.expiresAtMs) return ok(cached.token);
    const response = await fetchTokenResponse(request, now(), logger);
    if (!response.ok) return err(response.error);
    cached = grantFrom(response.value, now());
    return ok(cached.token);
  };

  const authorizedWrite = async (conversation: Conversation, write: ActivityWrite, activity: unknown): Promise<Result<Response, HostError>> => {
    // The only check of a click's or a kept card's serviceUrl; for a send, defence-in-depth behind the capture path's.
    if (!isTrustedBotServiceUrl(conversation.serviceUrl)) {
      logger?.error?.(LABELS[write.kind].refused, { serviceUrl: conversation.serviceUrl });
      return err(notificationFailed(`bot ${write.kind}: untrusted serviceUrl '${conversation.serviceUrl}'`));
    }
    const tokenRes = await getToken();
    if (!tokenRes.ok) return err(tokenRes.error);
    return writeActivity(conversation, write, activity, tokenRes.value, logger);
  };

  return {
    sendToConversation: async (ref, activity) => {
      const sent = await authorizedWrite(ref, { kind: "send" }, activity);
      return sent.ok ? ok(await postedMessageOf(ref, sent.value, logger)) : sent;
    },
    editMessage: async ({ messageId, ...conversation }, activity) => {
      const edited = await authorizedWrite(conversation, { kind: "edit", messageId }, activity);
      return edited.ok ? ok(undefined) : edited;
    },
  };
};
