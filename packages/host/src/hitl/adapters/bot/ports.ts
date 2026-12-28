/** Bot Framework ports (ADR-0060): where to post, how to post, and inbound token verification. */

import { err, ok } from "@fuguejs/framework";
import type { NodeId, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { EntraClientId } from "../../../domain/run-authority-contract.js";

/** Where Teams POSTs clicks and channel changes. */
export const TEAMS_MESSAGES_PATH = "/teams/messages";

/** The serializable subset of a Bot Framework conversation reference a proactive post needs. */
export interface ConversationReference {
  readonly serviceUrl: string;
  readonly conversationId: string;
  /** Informational, e.g. "msteams". */
  readonly channelId?: string | undefined;
  readonly botId?: string | undefined;
}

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

declare const teamsMessageIdBrand: unique symbol;
/** A posted message's own activity id: a click on its card carries it as `replyToId`, beside the click's own id. */
export type TeamsMessageId = string & { readonly [teamsMessageIdBrand]: "TeamsMessageId" };

export const parseTeamsMessageId = (raw: unknown): Result<TeamsMessageId, "teams-message-id-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as TeamsMessageId) : err("teams-message-id-invalid");

export type PostedMessage = Pick<ConversationReference, "serviceUrl" | "conversationId"> & { readonly messageId: TeamsMessageId };

/** The gate a review card is for. */
export type ReviewGate = { readonly runId: RunId; readonly nodeId: NodeId };

/** The messages showing each gate's open review. */
export interface ReviewCardStorePort {
  add(gate: ReviewGate, message: PostedMessage): Promise<Result<void, HostError>>;
  /** The gate's messages, each given to one taker and no longer kept: a decision is shown once, and a reroute can post the gate's next card meanwhile. */
  take(gate: ReviewGate): Promise<Result<readonly PostedMessage[], HostError>>;
}

/** A client fault (bad/expired/foreign token) vs an infra fault (JWKS fetch failed). */
export type BotAuthError =
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** The only trust boundary for inbound activities: it must fail closed. */
export type VerifyBotToken = (authHeader: string | undefined) => Promise<Result<void, BotAuthError>>;

/** For a listener that serves several bots (ADR-0132). */
export interface BotTokens {
  /** The bot the token says it is for. **Unverified**: good only for choosing what to verify. */
  readonly claimedBot: (authHeader: string | undefined) => Promise<EntraClientId | undefined>;
  readonly verifyFor: (appId: string) => VerifyBotToken;
}
