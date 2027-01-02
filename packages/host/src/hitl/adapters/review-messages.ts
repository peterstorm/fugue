/**
 * The messages that show an open review: keeps where each was posted, and once
 * its gate is decided, its review closed undecided, or its run was cancelled,
 * replaces it for everyone who sees it, whichever channel the decision came in
 * on. Best effort: nothing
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
  /** The gate's messages still kept; each stays until its edit succeeds and `remove` drops it. */
  list(gate: ReviewGate): Promise<Result<readonly M[], HostError>>;
  /** Drops every kept message `matches` names after its card was replaced; absent is ok. */
  remove(gate: ReviewGate, matches: (message: M) => boolean): Promise<Result<void, HostError>>;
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
  /** Shows on every message kept for the gate that its run was cancelled (#237). */
  readonly showCancelled: (gate: ReviewGate) => Promise<void>;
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
    notForgotten: (gate: ReviewGate, cause: string): void =>
      warn(`a finished review's ${message} was updated, but it is still kept for a later update`, gate, cause),
    noneKnown: (gate: ReviewGate): void => warn(`no review ${message} is known to show the outcome on`, gate),
  };
};

const gateKeyOf = (gate: ReviewGate): string => `${gate.runId}\x1f${gate.nodeId}`;

export const createReviewMessages = <M>(deps: ReviewMessagesDeps<M>): ReviewMessages<M> => {
  const { store, show, sameMessage, words } = deps;
  const warnings = warningsOf(deps);
  /** Messages a pass is already editing: a reroute's newer pass leaves the earlier card to its own outcome. */
  const inFlight = new Map<string, readonly M[]>();
  const inFlightAt = (gate: ReviewGate): readonly M[] => inFlight.get(gateKeyOf(gate)) ?? [];
  const isInFlight = (gate: ReviewGate, message: M): boolean => inFlightAt(gate).some((kept) => sameMessage(kept, message));
  const claim = (gate: ReviewGate, messages: readonly M[]): void => {
    if (messages.length === 0) return;
    inFlight.set(gateKeyOf(gate), [...inFlightAt(gate), ...messages]);
  };
  const release = (gate: ReviewGate, messages: readonly M[]): void => {
    const key = gateKeyOf(gate);
    const left = inFlightAt(gate).filter((kept) => !messages.some((message) => sameMessage(kept, message)));
    if (left.length === 0) inFlight.delete(key);
    else inFlight.set(key, left);
  };

  const showOnEach = async (gate: ReviewGate, outcome: ReviewOutcome, targets: readonly M[], forget: boolean): Promise<void> => {
    const shown = await Promise.all(targets.map(async (message) => ({ message, edited: await show(message, outcome) })));
    for (const { message, edited } of shown) {
      if (!edited.ok) {
        warnings.stillOpen(gate, formatHostError(edited.error));
        continue;
      }
      if (!forget) continue;
      const removed = await store.remove(gate, (kept) => sameMessage(kept, message));
      if (!removed.ok) warnings.notForgotten(gate, formatHostError(removed.error));
    }
  };

  /** On every message kept for the gate, and on `clicked`; there should be one. */
  const showOn = async (outcome: ReviewOutcome, clicked?: M): Promise<void> => {
    const gate = gateOf(outcome);
    const listed = await store.list(gate);
    if (!listed.ok) warnings.stillOpen(gate, formatHostError(listed.error));
    const kept = listed.ok ? listed.value : [];
    // A clicked message is usually a kept one too; the click names it more exactly, so it is the one edited.
    const candidates = clicked === undefined ? kept : [clicked, ...kept.filter((message) => !sameMessage(message, clicked))];
    const targets = candidates.filter((message) => !isInFlight(gate, message));
    if (listed.ok && candidates.length === 0) return warnings.noneKnown(gate);
    if (targets.length === 0) return;
    claim(gate, targets);
    try {
      await showOnEach(gate, outcome, targets, listed.ok);
    } finally {
      release(gate, targets);
    }
  };

  return {
    keep: async (gate, message) => {
      if (message === undefined) return warnings.notKept(gate, `${words.place} named no message`);
      const added = await store.add(gate, message);
      if (!added.ok) warnings.notKept(gate, formatHostError(added.error));
    },
    showDecision: (decision, clicked) => showOn({ kind: "decided", decision }, clicked),
    showExpired: (gate) => showOn({ kind: "expired", gate }),
    showCancelled: (gate) => showOn({ kind: "cancelled", gate }),
    finishClick: async (decision) => {
      const left = await store.list(decision);
      if (!left.ok) return warnings.stillOpen(decision, formatHostError(left.error));
      const targets = left.value.filter((message) => !isInFlight(decision, message));
      if (targets.length === 0) return;
      claim(decision, targets);
      try {
        await showOnEach(decision, { kind: "decided", decision }, targets, true);
      } finally {
        release(decision, targets);
      }
    },
  };
};
