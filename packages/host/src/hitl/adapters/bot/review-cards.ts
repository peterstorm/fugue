/**
 * The review cards standing in Teams: keeps where each was posted, and once its
 * gate is decided replaces it for everyone who sees it, whichever channel the
 * decision came in on. Best effort: nothing here fails a delivery or changes a
 * decision, and every failure is logged.
 */

import type { HumanAction } from "@fuguejs/framework";
import { formatHostError } from "../../../domain/host-error.js";
import type { LogPort } from "../../../ports.js";
import { cardMessage } from "../notification-content.js";
import { buildDecidedCard } from "./card.js";
import type { MessageEditPort, PostedMessage, ReviewCardStorePort, ReviewGate } from "./ports.js";

/** A gate's decision as its card states it. */
export type ShownDecision = ReviewGate & {
  readonly action: HumanAction;
  /** Who decided, as the card names them. */
  readonly by: string;
};

export interface ReviewCards {
  /** Keeps the message a gate's card was posted as; `undefined` when Teams named none. */
  readonly keep: (gate: ReviewGate, message: PostedMessage | undefined) => Promise<void>;
  /** Shows the decision on every card kept for its gate, and on `clicked`, the one it was made on. */
  readonly showDecision: (decision: ShownDecision, clicked?: PostedMessage) => Promise<void>;
}

/** A clicked card is usually a kept one too; the click also names the thread, so it is the one edited. */
const targetsOf = (kept: readonly PostedMessage[], clicked: PostedMessage | undefined): readonly PostedMessage[] =>
  clicked === undefined ? kept : [clicked, ...kept.filter(({ messageId }) => messageId !== clicked.messageId)];

export const createReviewCards = (deps: {
  readonly store: ReviewCardStorePort;
  readonly messages: MessageEditPort;
  readonly logger?: LogPort | undefined;
}): ReviewCards => {
  const { store, messages, logger } = deps;
  const warn = (message: string, { runId, nodeId }: ReviewGate, cause?: string): void => {
    logger?.warn?.(message, { runId, nodeId, ...(cause === undefined ? {} : { cause }) });
  };
  const warnStillOpen = (gate: ReviewGate, cause: string): void => warn("hitl/bot: a decided review's card still looks open in Teams", gate, cause);
  const warnNotKept = (gate: ReviewGate, cause: string): void =>
    warn("hitl/bot: the review card was posted, but only a click on it will update it", gate, cause);

  return {
    keep: async (gate, message) => {
      if (message === undefined) return warnNotKept(gate, "Teams named no message");
      const added = await store.add(gate, message);
      if (!added.ok) warnNotKept(gate, formatHostError(added.error));
    },
    showDecision: async (decision, clicked) => {
      const taken = await store.take(decision);
      if (!taken.ok) warnStillOpen(decision, formatHostError(taken.error));
      const targets = targetsOf(taken.ok ? taken.value : [], clicked);
      if (taken.ok && targets.length === 0) return warn("hitl/bot: no review card is known to show the decision on", decision);

      const card = cardMessage(buildDecidedCard(decision));
      const edits = await Promise.all(targets.map((message) => messages.editMessage(message, card)));
      for (const edited of edits) if (!edited.ok) warnStillOpen(decision, formatHostError(edited.error));
    },
  };
};
