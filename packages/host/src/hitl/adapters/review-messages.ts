/**
 * The messages that show an open review: keeps where each was posted, and once
 * its gate is decided, or its review closed undecided, replaces it for everyone
 * who sees it, whichever channel the decision came in on. Best effort: nothing
 * here fails a delivery or changes a decision, and every failure is logged.
 * `M` is how a transport names a message it posted.
 */

import type { Result } from "@fuguejs/framework";
import { formatHostError } from "../../domain/host-error.js";
import type { HostError } from "../../domain/host-error.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import type { LogPort } from "../../ports.js";
import type { ReviewGate, ReviewOutcome, ShownDecision } from "./review-outcome.js";

/** The messages showing each gate's open review. */
export interface ReviewMessageStorePort<M> {
  add(gate: ReviewGate, message: M): Promise<Result<void, HostError>>;
  /** The gate's messages, each given to one taker and no longer kept: a decision is shown once, and a reroute can post the gate's next message meanwhile. */
  take(gate: ReviewGate): Promise<Result<readonly M[], HostError>>;
}

export interface ReviewMessages<M> {
  /** Keeps the message a gate's review was posted as; `undefined` when the transport named none. */
  readonly keep: (gate: ReviewGate, message: M | undefined) => Promise<void>;
  /** Shows the decision on every message kept for its gate, and on `clicked`, the one it was made on. */
  readonly showDecision: (decision: ShownDecision, clicked?: M) => Promise<void>;
  /**
   * Shows a click's decision on the messages its own handler left: normally none,
   * all of them when the host stopped in between.
   */
  readonly finishClick: (decision: ShownDecision) => Promise<void>;
  /** Shows on every message kept for the gate that its review closed undecided. */
  readonly showExpired: (gate: ReviewGate) => Promise<void>;
}

/** What the transport's log lines say. */
interface TransportWords {
  readonly prefix: string;
  readonly place: string;
  readonly message: string;
}

interface ReviewMessagesDeps<M> {
  readonly store: ReviewMessageStorePort<M>;
  /** Replaces the message, and its buttons, with how its review ended. */
  readonly show: (message: M, outcome: ReviewOutcome) => Promise<Result<void, HostError>>;
  readonly sameMessage: (a: M, b: M) => boolean;
  readonly words: TransportWords;
  readonly logger?: LogPort | undefined;
}

const gateOf = (outcome: ReviewOutcome): ReviewGate => (outcome.kind === "decided" ? outcome.decision : outcome.gate);

const warningsOf = ({ logger, words: { prefix, place, message } }: Pick<ReviewMessagesDeps<unknown>, "logger" | "words">) => {
  const warn = (text: string, { runId, nodeId }: ReviewGate, cause?: string): void =>
    logWithoutThrowing(logger, "warn", `${prefix}: ${text}`, { runId, nodeId, ...(cause === undefined ? {} : { cause }) });
  return {
    stillOpen: (gate: ReviewGate, cause: string): void => warn(`a finished review's ${message} still looks open in ${place}`, gate, cause),
    notKept: (gate: ReviewGate, cause: string): void =>
      warn(`the review ${message} was posted, but only a click on it will update it`, gate, cause),
    noneKnown: (gate: ReviewGate): void => warn(`no review ${message} is known to show the outcome on`, gate),
  };
};

export const createReviewMessages = <M>(deps: ReviewMessagesDeps<M>): ReviewMessages<M> => {
  const { store, show, sameMessage, words } = deps;
  const warnings = warningsOf(deps);

  const showOnEach = async (outcome: ReviewOutcome, targets: readonly M[]): Promise<void> => {
    const shown = await Promise.all(targets.map((message) => show(message, outcome)));
    for (const edited of shown) if (!edited.ok) warnings.stillOpen(gateOf(outcome), formatHostError(edited.error));
  };

  /** On every message kept for the gate, and on `clicked`; there should be one. */
  const showOn = async (outcome: ReviewOutcome, clicked?: M): Promise<void> => {
    const gate = gateOf(outcome);
    const taken = await store.take(gate);
    if (!taken.ok) warnings.stillOpen(gate, formatHostError(taken.error));
    const kept = taken.ok ? taken.value : [];
    // A clicked message is usually a kept one too; the click names it more exactly, so it is the one edited.
    const targets = clicked === undefined ? kept : [clicked, ...kept.filter((message) => !sameMessage(message, clicked))];
    if (taken.ok && targets.length === 0) return warnings.noneKnown(gate);
    await showOnEach(outcome, targets);
  };

  return {
    keep: async (gate, message) => {
      if (message === undefined) return warnings.notKept(gate, `${words.place} named no message`);
      const added = await store.add(gate, message);
      if (!added.ok) warnings.notKept(gate, formatHostError(added.error));
    },
    showDecision: (decision, clicked) => showOn({ kind: "decided", decision }, clicked),
    showExpired: (gate) => showOn({ kind: "expired", gate }),
    finishClick: async (decision) => {
      const left = await store.take(decision);
      if (!left.ok) return warnings.stillOpen(decision, formatHostError(left.error));
      await showOnEach({ kind: "decided", decision }, left.value);
    },
  };
};
