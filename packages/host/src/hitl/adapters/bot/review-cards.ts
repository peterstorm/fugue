/**
 * The review cards standing in Teams: keeps where each was posted, and once its
 * gate is decided, or its review closed undecided, replaces it for everyone who
 * sees it, whichever channel the decision came in on. Best effort: nothing here
 * fails a delivery or changes a decision, and every failure is logged.
 */

import { formatHostError } from "../../../domain/host-error.js";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { LogPort } from "../../../ports.js";
import { cardMessage } from "../notification-content.js";
import { buildDecidedCard, buildExpiredCard } from "./card.js";
import type { ShownDecision } from "./card.js";
import type { MessageEditPort, PostedMessage, ReviewCardStorePort, ReviewGate } from "./ports.js";

export interface ReviewCards {
  /** Keeps the message a gate's card was posted as; `undefined` when Teams named none. */
  readonly keep: (gate: ReviewGate, message: PostedMessage | undefined) => Promise<void>;
  /** Shows the decision on every card kept for its gate, and on `clicked`, the one it was made on. */
  readonly showDecision: (decision: ShownDecision, clicked?: PostedMessage) => Promise<void>;
  /**
   * Shows a click's decision on the cards its own handler left: normally none,
   * all of them when the host stopped in between.
   */
  readonly finishClick: (decision: ShownDecision) => Promise<void>;
  /** Shows on every card kept for the gate that its review closed undecided. */
  readonly showExpired: (gate: ReviewGate) => Promise<void>;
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
    logWithoutThrowing(logger, "warn", message, { runId, nodeId, ...(cause === undefined ? {} : { cause }) });
  };
  const warnStillOpen = (gate: ReviewGate, cause: string): void => warn("hitl/bot: a finished review's card still looks open in Teams", gate, cause);
  const warnNotKept = (gate: ReviewGate, cause: string): void =>
    warn("hitl/bot: the review card was posted, but only a click on it will update it", gate, cause);

  const editAll = async (gate: ReviewGate, card: unknown, targets: readonly PostedMessage[]): Promise<void> => {
    const edits = await Promise.all(targets.map((message) => messages.editMessage(message, cardMessage(card))));
    for (const edited of edits) if (!edited.ok) warnStillOpen(gate, formatHostError(edited.error));
  };

  /** `card` on every message kept for the gate, and on `clicked`; there should be one. */
  const showOn = async (gate: ReviewGate, card: unknown, clicked?: PostedMessage): Promise<void> => {
    const taken = await store.take(gate);
    if (!taken.ok) warnStillOpen(gate, formatHostError(taken.error));
    const targets = targetsOf(taken.ok ? taken.value : [], clicked);
    if (taken.ok && targets.length === 0) return warn("hitl/bot: no review card is known to show the outcome on", gate);
    await editAll(gate, card, targets);
  };

  return {
    keep: async (gate, message) => {
      if (message === undefined) return warnNotKept(gate, "Teams named no message");
      const added = await store.add(gate, message);
      if (!added.ok) warnNotKept(gate, formatHostError(added.error));
    },
    showDecision: (decision, clicked) => showOn(decision, buildDecidedCard(decision), clicked),
    showExpired: (gate) => showOn(gate, buildExpiredCard(gate)),
    finishClick: async (decision) => {
      const left = await store.take(decision);
      if (!left.ok) return warnStillOpen(decision, formatHostError(left.error));
      await editAll(decision, buildDecidedCard(decision), left.value);
    },
  };
};
