// TransitionOrdinal — the kernel's durable count of committed transitions.
//
// Every checkpoint a `JobLike` persists carries, next to `state` and
// `context`, how many transitions the run has committed before it. The runner
// stamps each `appendEvent` with a dedup key derived from that ordinal, so:
//
//   - a crash between `appendEvent` and `updateData` restarts from the prior
//     checkpoint with the SAME ordinal; the re-derived transition re-derives
//     the same key and the adapter drops the duplicate;
//   - a later run call over the same durable job (a HITL resume, a park
//     resume, a queue retry) continues from the persisted ordinal, so no key
//     a resumed slice derives can repeat one an earlier slice committed, even
//     when the slice walks the very same (state, event) transitions.
//
// Pure: no I/O, no clock, no crypto (the kernel stays runtime-agnostic; a
// shell that wants a collision-resistant key digests `transitionDedupPreimage`).

import { type Result, ok, err } from "../types/result.js";
import { safeDiagnosticRender } from "../types/safe-error.js";

/**
 * The `{ state, context, transitions }` checkpoint a `JobLike` commits: the
 * shape of `KernelCheckpoint`, spelled here so this leaf module imports
 * nothing from the kernel types that import it.
 */
export interface CheckpointCommit<S, C> {
  readonly state: S;
  readonly context: C;
  readonly transitions: TransitionOrdinal;
}

declare const TRANSITION_ORDINAL: unique symbol;

/**
 * How many transitions a run committed before a checkpoint: a non-negative
 * safe integer. It is wire data in every durable adapter, so it is only ever
 * minted by `parseTransitionOrdinal` (untrusted input), `GENESIS_TRANSITIONS`
 * or `nextTransitionOrdinal` (the runner's own count).
 */
export type TransitionOrdinal = number & { readonly [TRANSITION_ORDINAL]: true };

/** The ordinal of a run that has committed no transition yet. */
export const GENESIS_TRANSITIONS = 0 as TransitionOrdinal;

/** The checkpoint envelope field the ordinal is persisted under. */
export const TRANSITIONS_FIELD = "transitions";

/**
 * Parse an untrusted value into a `TransitionOrdinal`: a non-negative safe
 * integer. Negative, fractional, non-finite, unsafe and non-number values are
 * refused. `-0` normalizes to `0`, the value JSON persists.
 */
export const parseTransitionOrdinal = (raw: unknown): Result<TransitionOrdinal, string> =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? ok((raw === 0 ? 0 : raw) as TransitionOrdinal)
    : err(`${TRANSITIONS_FIELD} must be a non-negative safe integer, got ${safeDiagnosticRender(raw)}`);

/**
 * Parse the ordinal a persisted checkpoint envelope records. A checkpoint
 * written before the kernel persisted ordinals has no `transitions` field: an
 * ABSENT field is the genesis ordinal. A PRESENT field must parse; a present
 * but invalid one (negative, fractional, string, NaN, `undefined`) is
 * refused, never defaulted.
 *
 * This is the READ rule. The write boundary is stricter
 * (`parseCheckpointCommit`): no adapter commits a checkpoint without an
 * ordinal. So an absent field means a legacy checkpoint, or one that LOST its
 * ordinal after it was written (a partial write, a manual edit), and the read
 * cannot tell the two apart. Each adapter bounds the second case:
 *
 * - the file adapter never resumes from the checkpoint's ordinal: it resumes
 *   from its event log's length, the ordinal every logged key is below;
 * - the BullMQ adapter writes the ordinal on enqueue and on every checkpoint,
 *   and logs a warning for job data that records none before reading it as
 *   genesis;
 * - the host's run store journals no keyed events, so its ordinal keys nothing
 *   a lost field could repeat.
 *
 * Reading a genuinely legacy checkpoint as genesis is safe for dedup: the keys
 * its run already committed were derived from a different preimage,
 * `<prevStateKey>|<attempt digits>|<eventType>`, and the two shapes cannot
 * meet. A new preimage (`transitionDedupPreimage`) starts with the ordinal's
 * decimal digits and a `|`, and its second field always holds the `:` after
 * the length prefix; a legacy preimage's second field is the attempt's digits
 * only. So a legacy key and a new key coincide only when the legacy state key
 * itself starts with decimal digits followed by `|` and embeds the new
 * preimage's own length prefix (a state key such as `12|4:ab`). No DAG state
 * key can: each starts with a letter (its phase kind). A custom machine whose
 * `stateKey` (`Machine.stateKey`) returns such keys is exposed only on this
 * legacy read; the precondition is stated on that contract.
 */
export const parseCheckpointTransitions = (envelope: object): Result<TransitionOrdinal, string> =>
  Object.hasOwn(envelope, TRANSITIONS_FIELD)
    ? parseTransitionOrdinal(Reflect.get(envelope, TRANSITIONS_FIELD))
    : ok(GENESIS_TRANSITIONS);

/**
 * Parse the checkpoint a `JobLike` adapter is asked to commit (`updateData`).
 * The write boundary is stricter than the read: the ordinal is REQUIRED. The
 * kernel supplies it on every commit, so an absent one (an untyped caller, a
 * custom executor) is refused, never defaulted, exactly as an invalid one is:
 * committing it would reset the run to genesis and let later dedup keys repeat
 * ones earlier slices logged. Returns the `{ state, context, transitions }`
 * envelope with the ordinal parsed; any other field is dropped.
 */
export const parseCheckpointCommit = <S, C>(
  checkpoint: CheckpointCommit<S, C>,
): Result<CheckpointCommit<S, C>, string> => {
  if (typeof checkpoint !== "object" || checkpoint === null || Array.isArray(checkpoint)) {
    return err(`a checkpoint must be a { state, context, ${TRANSITIONS_FIELD} } object, got ${safeDiagnosticRender(checkpoint)}`);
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

/**
 * The event's `type` discriminant, or a fixed placeholder for an event that
 * has none. The preimage's only reading of the event.
 */
const eventTypeOf = (event: unknown): string => {
  if (typeof event !== "object" || event === null || !("type" in event)) return "<event>";
  return typeof event.type === "string" ? event.type : "<event>";
};

/**
 * The ONE dedup-key preimage of a committed transition:
 * `<ordinal>|<prevStateKey length>:<prevStateKey>|<eventType>`.
 *
 * Unambiguous: the ordinal is decimal digits and ends at the first `|`; the
 * length prefix fixes exactly where the state key ends, so a `|` or `:` inside
 * it cannot be read as a separator; the event type runs to the end. Two
 * distinct (ordinal, state key, event type) triples never share a preimage.
 *
 * The runner's fallback keyer uses the preimage verbatim; a shell digests it
 * (`sha256DedupKey`) when its adapter needs a bounded, charset-safe key.
 */
export const transitionDedupPreimage = (
  ordinal: TransitionOrdinal,
  prevStateKey: string,
  event: unknown,
): string => `${ordinal}|${prevStateKey.length}:${prevStateKey}|${eventTypeOf(event)}`;
