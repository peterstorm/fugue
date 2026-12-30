/** Telegram ports (ADR-0138): what the review flow needs of the Bot API, and what it keeps in Redis. */

import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { DurationMs } from "../../../domain/primitives.js";
import type { TelegramChatId, TelegramMessageId } from "../../../domain/telegram-id.js";
import type { TelegramPressId } from "../../types.js";
import type { ReviewMessageStorePort } from "../review-messages.js";
import type { ReviewGate } from "../review-outcome.js";
import type { TelegramText } from "./message.js";
import type { PressToken } from "./press.js";

/** Why a call came to nothing. None carries a URL: the bot's token is part of it. */
export type TelegramFailure =
  /** No answer; `cause` is the fault's name or code, never its message. */
  | { readonly kind: "unreachable"; readonly cause: string }
  | { readonly kind: "unreadable"; readonly status: number }
  /** Telegram's own description. */
  | { readonly kind: "refused"; readonly status: number; readonly description: string; readonly retryAfter?: DurationMs };

export interface TelegramButton {
  readonly text: string;
  readonly data: string;
}

/** One update as received; `press` is its callback query, still unparsed, absent for any other. */
export interface TelegramUpdate {
  readonly updateId: number;
  readonly press?: unknown;
}

export interface TelegramApi {
  /** The message as posted; `ok(undefined)` when it was posted but the answer did not name it. */
  sendMessage(chat: TelegramChatId, message: TelegramText, buttons: readonly TelegramButton[]): Promise<Result<TelegramMessageId | undefined, TelegramFailure>>;
  /** Replaces the text and takes the buttons away; a message that already says so is a success. */
  editMessage(chat: TelegramChatId, message: TelegramMessageId, text: TelegramText): Promise<Result<void, TelegramFailure>>;
  /** Ends the pressed button's spinner and shows the presser `text`, at most 200 characters. */
  answerPress(press: TelegramPressId, text: string, prominence: "passing" | "alert"): Promise<Result<void, TelegramFailure>>;
  /** Waits for updates from `from` on, and tells Telegram that every earlier one is dealt with. */
  getUpdates(from: number | undefined, stop: AbortSignal): Promise<Result<readonly TelegramUpdate[], TelegramFailure>>;
}

/** A review message, and the token its buttons carry. */
export interface PostedReview {
  readonly chat: TelegramChatId;
  readonly message: TelegramMessageId;
  readonly token: PressToken;
}

export type PostedReviewStorePort = ReviewMessageStorePort<PostedReview>;

/** What each button token stands for, kept as long as the run. */
export interface PressStorePort {
  issue(gate: ReviewGate): Promise<Result<PressToken, HostError>>;
  /** `undefined` once revoked or expired. */
  gateOf(token: PressToken): Promise<Result<ReviewGate | undefined, HostError>>;
  /** A review that is over: a late press must not decide the gate's next one. */
  revoke(token: PressToken): Promise<Result<void, HostError>>;
}

/** Telegram gives a bot's updates to one poller at a time, so the hosts that share a bot take turns. */
export interface PollLeasePort {
  /** Takes or renews it; `false` while another host has it. */
  hold(): Promise<Result<boolean, HostError>>;
  release(): Promise<Result<void, HostError>>;
}
