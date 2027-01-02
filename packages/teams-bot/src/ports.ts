/** Bot Framework ports and contract shapes, with no dependency on the Fugue host. */

import { err, ok } from "./result.js";
import type { Result } from "./result.js";

/** The serializable subset of a Bot Framework conversation reference a proactive post needs. */
export interface ConversationReference {
  readonly serviceUrl: string;
  readonly conversationId: string;
  /** Informational, e.g. "msteams". */
  readonly channelId?: string | undefined;
  readonly botId?: string | undefined;
}

declare const teamsMessageIdBrand: unique symbol;
/** A posted message's own activity id: a click on its card carries it as `replyToId`. */
export type TeamsMessageId = string & { readonly [teamsMessageIdBrand]: "TeamsMessageId" };

export const parseTeamsMessageId = (raw: unknown): Result<TeamsMessageId, "teams-message-id-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as TeamsMessageId) : err("teams-message-id-invalid");

export type PostedMessage = Pick<ConversationReference, "serviceUrl" | "conversationId"> & {
  readonly messageId: TeamsMessageId;
};

/** A client fault (bad/expired/foreign token) vs an infra fault (JWKS fetch failed). */
export type BotAuthError =
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** The only trust boundary for inbound activities: it must fail closed. */
export type VerifyBotToken = (authHeader: string | undefined) => Promise<Result<void, BotAuthError>>;

/** The verified bot token names its app id (audience); the caller binds it to its own brand. */
export type VerifiedBotOf = (authHeader: string | undefined) => Promise<Result<string, BotAuthError>>;

export type BotTokenUnavailable = { readonly kind: "bot-token-unavailable"; readonly reason: string };

/** A failed Bot Framework connector write, structurally a notification-failed HostError. */
export type BotConnectorError = { readonly kind: "notification-failed"; readonly operation: string };

export interface BotConnectorPort {
  /** The message as posted; `ok(undefined)` when it was posted but Teams did not say as what. */
  sendToConversation(ref: ConversationReference, activity: unknown): Promise<Result<PostedMessage | undefined, BotConnectorError>>;
}

/** Edits a message the bot posted, for everyone who sees it. */
export interface MessageEditPort {
  editMessage(message: PostedMessage, activity: unknown): Promise<Result<void, BotConnectorError>>;
}
