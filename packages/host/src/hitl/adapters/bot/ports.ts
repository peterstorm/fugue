/** Bot Framework ports (ADR-0060): where to post, how to post, and inbound token verification. */

import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";

/** The serializable subset of a Bot Framework conversation reference a proactive post needs. */
export interface ConversationReference {
  readonly serviceUrl: string;
  readonly conversationId: string;
  /** Informational, e.g. "msteams". */
  readonly channelId?: string | undefined;
  readonly botId?: string | undefined;
}

/**
 * The default reference records the most recently observed bot channel for
 * operational use; per-team references (FR-041) route a team's cards to its own
 * channel. Routing is a confidentiality measure, not the action gate (that is
 * click-time authorization). Review delivery never falls back to the default.
 */
export interface ConversationStorePort {
  saveDefaultReference(ref: ConversationReference): Promise<Result<void, HostError>>;
  getDefaultReference(): Promise<Result<ConversationReference | null, HostError>>;
  saveTeamReference(team: string, ref: ConversationReference): Promise<Result<void, HostError>>;
  /** `ok(null)` when the team has none. */
  getTeamReference(team: string): Promise<Result<ConversationReference | null, HostError>>;
}

export interface BotConnectorPort {
  sendToConversation(ref: ConversationReference, activity: unknown): Promise<Result<void, HostError>>;
}

/** A client fault (bad/expired/foreign token) vs an infra fault (JWKS fetch failed). */
export type BotAuthError =
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** The only trust boundary for inbound activities: it must fail closed. */
export type VerifyBotToken = (authHeader: string | undefined) => Promise<Result<void, BotAuthError>>;
