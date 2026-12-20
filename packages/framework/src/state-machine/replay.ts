// Pure event-log fold: reconstructs machine state from a recorded log without
// re-invoking `node.run` or any side effect.

import type { Machine, RecordedEvent } from "./types.js";

/**
 * One fold step: apply a raw event or a `RecordedEvent` envelope (unwrapped)
 * through the pure transition. The single unwrap and `as E` cast site, shared by
 * `replayEvents` and `proveResumeAgreement` so the two cannot drift. A raw event
 * shaped exactly like an envelope is unwrapped too. Throws only if
 * `machine.transition` does; boundary callers map that to `Result` (FR-040).
 */
export const foldStep = <S, E, C>(
  current: { state: S; context: C },
  entry: E | RecordedEvent<unknown>,
  machine: Machine<S, E, C>,
): { state: S; context: C } => {
  const event = (isRecordedEvent(entry) ? entry.event : entry) as E;
  return machine.transition(current.state, event, current.context);
};

/** Rebuild state by folding raw events or `RecordedEvent` envelopes from `initial`. */
export function replayEvents<S, E, C>(
  events: readonly RecordedEvent<unknown>[],
  machine: Machine<S, E, C>,
  initial: { state: S; context: C },
): { state: S; context: C };
export function replayEvents<S, E, C>(
  events: readonly E[],
  machine: Machine<S, E, C>,
  initial: { state: S; context: C },
): { state: S; context: C };
export function replayEvents<S, E, C>(
  events: readonly (E | RecordedEvent<unknown>)[],
  machine: Machine<S, E, C>,
  initial: { state: S; context: C },
): { state: S; context: C } {
  let current = initial;
  for (const entry of events) {
    current = foldStep(current, entry, machine);
  }
  return current;
}

/** Replay only events recorded strictly before `untilMs`: the state as of that moment. */
export const replayEventsUntil = <S, E, C>(
  events: readonly RecordedEvent<unknown>[],
  machine: Machine<S, E, C>,
  initial: { state: S; context: C },
  untilMs: number,
): { state: S; context: C } => {
  if (!Number.isFinite(untilMs)) {
    throw new RangeError(
      `[replayEventsUntil] untilMs must be a finite number; got ${untilMs}`,
    );
  }
  const filtered = events.filter((e) => e.recordedAtMs < untilMs);
  return replayEvents(filtered, machine, initial);
};

/**
 * Fold only events with `recordedAtMs` in `[fromMs, toMs)` from `initial`. For
 * Redis Streams, `EventLogReader.readEventsBetween` filters server-side.
 */
export const replayEventSlice = <S, E, C>(
  events: readonly RecordedEvent<unknown>[],
  machine: Machine<S, E, C>,
  initial: { state: S; context: C },
  fromMs: number,
  toMs: number,
): { state: S; context: C } => {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    throw new RangeError(
      `[replayEventSlice] fromMs and toMs must be finite numbers; got fromMs=${fromMs}, toMs=${toMs}`,
    );
  }
  if (toMs < fromMs) {
    throw new RangeError(
      `[replayEventSlice] toMs (${toMs}) must be >= fromMs (${fromMs})`,
    );
  }
  const filtered = events.filter(
    (e) => e.recordedAtMs >= fromMs && e.recordedAtMs < toMs,
  );
  return replayEvents(filtered, machine, initial);
};

/**
 * The one structural test for a `{ recordedAtMs, event, synthetic? }` envelope,
 * shared by this fold and the BullMQ stream reader so the two cannot drift.
 */
export function isRecordedEvent(v: unknown): v is RecordedEvent<unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    "recordedAtMs" in v &&
    typeof (v as { recordedAtMs: unknown }).recordedAtMs === "number" &&
    "event" in v &&
    ("synthetic" in v
      ? typeof (v as { synthetic: unknown }).synthetic === "boolean"
      : true)
  );
}
