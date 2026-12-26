// TransitionOrdinal — the kernel's durable count of committed transitions,
// persisted in every checkpoint and folded into each `appendEvent` dedup key:
//
//   - a crash between `appendEvent` and `updateData` restarts with the same
//     ordinal, re-derives the same key, and the adapter drops the duplicate;
//   - a later run over the same job (HITL resume, park resume, queue retry)
//     continues from the persisted ordinal, so no resumed key can repeat one an
//     earlier slice committed, even over the same (state, event) transitions.
//
// Pure. The kernel digests `transitionDedupPreimage` into the key (`dedup-key.ts`).

import { type Result, ok, err } from "../types/result.js";
import { safeDiagnosticRender } from "../types/safe-error.js";

/** The shape of `KernelCheckpoint`, spelled here so this leaf imports nothing from the kernel types. */
export interface CheckpointCommit<S, C> {
  readonly state: S;
  readonly context: C;
  readonly transitions: TransitionOrdinal;
}

declare const TRANSITION_ORDINAL: unique symbol;

/**
 * How many transitions a run committed before a checkpoint: a non-negative safe
 * integer, minted only by `parseTransitionOrdinal`, `GENESIS_TRANSITIONS` or
 * `nextTransitionOrdinal`.
 */
export type TransitionOrdinal = number & { readonly [TRANSITION_ORDINAL]: true };

/** The ordinal of a run that has committed no transition yet. */
export const GENESIS_TRANSITIONS = 0 as TransitionOrdinal;

/** The checkpoint envelope field the ordinal is persisted under. */
export const TRANSITIONS_FIELD = "transitions";

/** Why a value is not a `TransitionOrdinal`. `message` is one printable line. */
export interface InvalidTransitionOrdinal {
  readonly kind: "invalid-transition-ordinal";
  readonly message: string;
}

/** Why a checkpoint cannot be committed. `message` is one printable line. */
export type CheckpointCommitError =
  | InvalidTransitionOrdinal
  | { readonly kind: "not-a-checkpoint"; readonly message: string };

/** Parse an untrusted value into a `TransitionOrdinal`. `-0` normalizes to `0`, as JSON persists it. */
export const parseTransitionOrdinal = (raw: unknown): Result<TransitionOrdinal, InvalidTransitionOrdinal> =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? ok((raw === 0 ? 0 : raw) as TransitionOrdinal)
    : err({
        kind: "invalid-transition-ordinal",
        message: `${TRANSITIONS_FIELD} must be a non-negative safe integer, got ${safeDiagnosticRender(raw)}`,
      });

/**
 * Parse the ordinal a persisted checkpoint records (the read rule). An absent
 * field (a pre-ordinal checkpoint) is genesis; a present field must parse and
 * is never defaulted.
 *
 * The write boundary (`parseCheckpointCommit`) always requires the ordinal, so
 * an absent field is either legacy or lost after writing, indistinguishably.
 * Each adapter bounds the lost case: the file adapter resumes from its event
 * log's length; the BullMQ adapter writes the ordinal on enqueue and every
 * checkpoint and warns before reading a missing one as genesis; the host's run
 * store journals no keyed events.
 *
 * Reading a legacy checkpoint as genesis is dedup-safe: legacy keys came from
 * `<prevStateKey>|<attempt digits>|<eventType>`, and a new preimage's second
 * field always holds a `:` after the length prefix. The shapes coincide only
 * for a legacy state key starting with digits and `|` that embeds the length
 * prefix (e.g. `12|4:ab`); DAG state keys start with a letter, and
 * `Machine.stateKey` states the precondition.
 */
export const parseCheckpointTransitions = (envelope: object): Result<TransitionOrdinal, InvalidTransitionOrdinal> =>
  Object.hasOwn(envelope, TRANSITIONS_FIELD)
    ? parseTransitionOrdinal(Reflect.get(envelope, TRANSITIONS_FIELD))
    : ok(GENESIS_TRANSITIONS);

/**
 * Parse the checkpoint a `JobLike` adapter is asked to commit. The ordinal is
 * required: defaulting an absent one would reset the run to genesis and let
 * later dedup keys repeat logged ones. Other fields are dropped.
 */
export const parseCheckpointCommit = <S, C>(
  checkpoint: CheckpointCommit<S, C>,
): Result<CheckpointCommit<S, C>, CheckpointCommitError> => {
  if (typeof checkpoint !== "object" || checkpoint === null || Array.isArray(checkpoint)) {
    return err({
      kind: "not-a-checkpoint",
      message: `a checkpoint must be a { state, context, ${TRANSITIONS_FIELD} } object, got ${safeDiagnosticRender(checkpoint)}`,
    });
  }
  const transitions = parseTransitionOrdinal(checkpoint.transitions);
  return transitions.ok
    ? ok({ state: checkpoint.state, context: checkpoint.context, transitions: transitions.value })
    : transitions;
};

/**
 * The ordinal after one more committed transition. Throws only past
 * `Number.MAX_SAFE_INTEGER` (2^53 − 1 transitions), the type's own invariant.
 */
export const nextTransitionOrdinal = (ordinal: TransitionOrdinal): TransitionOrdinal => {
  const next = ordinal + 1;
  if (!Number.isSafeInteger(next)) {
    throw new RangeError(`transition ordinal overflow: ${ordinal} + 1 is not a safe integer`);
  }
  return next as TransitionOrdinal;
};

/** The event's `type` discriminant, or a placeholder: the preimage's only reading of the event. */
const eventTypeOf = (event: unknown): string => {
  if (typeof event !== "object" || event === null || !("type" in event)) return "<event>";
  return typeof event.type === "string" ? event.type : "<event>";
};

/**
 * The dedup-key preimage of a committed transition:
 * `<ordinal>|<prevStateKey length>:<prevStateKey>|<eventType>`. The length
 * prefix makes it unambiguous, so distinct triples never share a preimage.
 * Unbounded and `|`-bearing, so it is digested (`sha256DedupKey`) before it is a key.
 */
export const transitionDedupPreimage = (
  ordinal: TransitionOrdinal,
  prevStateKey: string,
  event: unknown,
): string => `${ordinal}|${prevStateKey.length}:${prevStateKey}|${eventTypeOf(event)}`;
