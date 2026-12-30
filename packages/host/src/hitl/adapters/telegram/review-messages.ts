/** The review messages standing in Telegram: `review-messages.ts` with the bot's text and its edit. */

import { err, ok } from "@fuguejs/framework";
import type { HostError } from "../../../domain/host-error.js";
import type { LogPort } from "../../../ports.js";
import { createReviewMessages } from "../review-messages.js";
import type { ReviewMessages } from "../review-messages.js";
import { describeTelegramFailure } from "./api.js";
import { closedTextOf } from "./message.js";
import type { PostedReview, PostedReviewStorePort, TelegramApi, TelegramFailure } from "./ports.js";

export type TelegramReviewMessages = ReviewMessages<PostedReview>;

export const notificationFailed = (what: string, failure: TelegramFailure): HostError => ({
  kind: "notification-failed",
  operation: `${what}: ${describeTelegramFailure(failure)}`,
});

export const createTelegramReviewMessages = (deps: {
  readonly api: Pick<TelegramApi, "editMessage">;
  readonly store: PostedReviewStorePort;
  readonly logger?: LogPort | undefined;
}): TelegramReviewMessages =>
  createReviewMessages<PostedReview>({
    store: deps.store,
    // For the reader: buttons left standing name an opening that is over, so they decide nothing.
    show: async ({ chat, message }, outcome) => {
      const edited = await deps.api.editMessage(chat, message, closedTextOf(outcome));
      return edited.ok ? ok(undefined) : err(notificationFailed("Telegram message edit", edited.error));
    },
    sameMessage: (a, b) => a.chat === b.chat && a.message === b.message,
    words: { prefix: "hitl/telegram", place: "Telegram", message: "message" },
    logger: deps.logger,
  });
