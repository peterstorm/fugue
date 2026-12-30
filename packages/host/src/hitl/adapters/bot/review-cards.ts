/** The review cards standing in Teams: `review-messages.ts` with the bot's card and message edit. */

import type { LogPort } from "../../../ports.js";
import { cardMessage } from "../notification-content.js";
import { createReviewMessages } from "../review-messages.js";
import type { ReviewMessages } from "../review-messages.js";
import { buildClosedCard } from "./card.js";
import type { MessageEditPort, PostedMessage, ReviewCardStorePort } from "./ports.js";

export type ReviewCards = ReviewMessages<PostedMessage>;

export const createReviewCards = (deps: {
  readonly store: ReviewCardStorePort;
  readonly messages: MessageEditPort;
  readonly logger?: LogPort | undefined;
}): ReviewCards =>
  createReviewMessages<PostedMessage>({
    store: deps.store,
    show: (message, outcome) => deps.messages.editMessage(message, cardMessage(buildClosedCard(outcome))),
    sameMessage: (a, b) => a.messageId === b.messageId,
    words: { prefix: "hitl/bot", place: "Teams", message: "card" },
    logger: deps.logger,
  });
