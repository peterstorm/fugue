/** Bot Framework ports (ADR-0060): where to post, how to post, and inbound token verification. */

import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { EntraClientId } from "../../../domain/run-authority-contract.js";
import type { ReviewMessageStorePort } from "../review-messages.js";
import type {
  BotAuthError,
  ConversationReference,
  PostedMessage,
  TeamsMessageId,
} from "@fuguejs/teams-bot";
import { parseTeamsMessageId } from "@fuguejs/teams-bot";

export { parseTeamsMessageId };
export type { BotAuthError, ConversationReference, PostedMessage, TeamsMessageId };

/** Where Teams POSTs clicks and channel changes. */
export const TEAMS_MESSAGES_PATH = "/teams/messages";

/**
 * What claiming a team's review channel came to. `held-elsewhere`: another of
 * the team's channels already holds it, and nothing was written.
 */
export type TeamReferenceClaim = "claimed" | "renewed" | "held-elsewhere";

/** Where the bot was removed from: one channel, or the whole team with every channel in it. */
export type BotRemoval =
  | { readonly kind: "channel"; readonly conversationId: string }
  | { readonly kind: "team" };

/**
 * The default reference records the channel the bot was last added to, for
 * operational use; per-team references (FR-041) route a team's cards to its own
 * channel. Routing is a confidentiality measure, not the action gate (that is
 * click-time authorization). Review delivery never falls back to the default.
 */
export interface ConversationStorePort {
  saveDefaultReference(ref: ConversationReference): Promise<Result<void, HostError>>;
  getDefaultReference(): Promise<Result<ConversationReference | null, HostError>>;
  /** The first channel keeps the team's reviews until the bot is removed from it; that channel's own claim renews its reference. */
  claimTeamReference(team: string, ref: ConversationReference): Promise<Result<TeamReferenceClaim, HostError>>;
  /** `true` when the removal took the team's review channel away. */
  releaseTeamReference(team: string, removal: BotRemoval): Promise<Result<boolean, HostError>>;
  /** `ok(null)` when the team has none. */
  getTeamReference(team: string): Promise<Result<ConversationReference | null, HostError>>;
}

export interface BotConnectorPort {
  /** The message as posted; `ok(undefined)` when it was posted but Teams did not say as what. */
  sendToConversation(ref: ConversationReference, activity: unknown): Promise<Result<PostedMessage | undefined, HostError>>;
}

/**
 * Edits a message the bot posted, for everyone who sees it. The card that
 * answers a click reaches only its clicker (seen live, 2026-12-25).
 */
export interface MessageEditPort {
  editMessage(message: PostedMessage, activity: unknown): Promise<Result<void, HostError>>;
}

export type ReviewCardStorePort = ReviewMessageStorePort<PostedMessage>;

/** The only trust boundary for inbound activities: it must fail closed. */
export type VerifyBotToken = (authHeader: string | undefined) => Promise<Result<void, BotAuthError>>;

/**
 * For a listener that serves several bots (ADR-0132): the bot a token is for, given
 * only once the token is verified for that bot, so nothing can be routed on a claim.
 */
export type VerifiedBotOf = (authHeader: string | undefined) => Promise<Result<EntraClientId, BotAuthError>>;
