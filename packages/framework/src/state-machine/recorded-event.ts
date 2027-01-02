// Branded event-log envelope: mint and check `RecordedEvent` values.
//
// The brand is nominal at compile time and backed by a module-private WeakSet
// at runtime. It is invisible in the object shape, so persisted envelopes stay
// `{ recordedAtMs, event, synthetic? }`; reader seams reconstruct the brand
// with `parseRecordedEvent` after deserialization.

declare const recordedEventBrand: unique symbol;

/**
 * Event-log envelope: a domain event plus the wall-clock time it was committed,
 * stamped by every `JobLike.appendEvent` implementation alike.
 *
 * Minted only by `recordedEvent` (or a reader's `parseRecordedEvent`) so a raw
 * event can never be structurally mistaken for an envelope.
 */
export interface RecordedEvent<E> {
  /** Compile-time-only brand carried by the private module symbol. */
  readonly [recordedEventBrand]: true;
  /** ms-since-epoch when the event was appended to the durable log. */
  readonly recordedAtMs: number;
  readonly event: E;
  /**
   * `true` when `recordedAtMs` was synthesised (e.g. `0` after a malformed Redis
   * Stream entry ID); forensic time-range queries should skip it. Omitted on
   * real timestamps.
   */
  readonly synthetic?: boolean;
}

export interface RecordedEventOptions {
  readonly synthetic?: boolean | undefined;
}

const issuedEvents = new WeakSet<object>();

/** Mint a branded envelope; `synthetic` is kept only when explicitly supplied. */
export const recordedEvent = <E>(
  recordedAtMs: number,
  event: E,
  opts?: RecordedEventOptions,
): RecordedEvent<E> => {
  const envelope =
    opts?.synthetic === undefined
      ? { recordedAtMs, event }
      : { recordedAtMs, event, synthetic: opts.synthetic };
  issuedEvents.add(envelope);
  return envelope as RecordedEvent<E>;
};

/** Whether a value is an envelope minted by `recordedEvent` in this module instance. */
export const isRecordedEvent = (value: unknown): value is RecordedEvent<unknown> =>
  typeof value === "object" && value !== null && issuedEvents.has(value);

type PersistedEnvelopeShape = {
  readonly recordedAtMs: number;
  readonly event: unknown;
  readonly synthetic?: boolean;
};

const hasPersistedEnvelopeShape = (value: unknown): value is PersistedEnvelopeShape =>
  typeof value === "object" &&
  value !== null &&
  "recordedAtMs" in value &&
  typeof (value as { recordedAtMs: unknown }).recordedAtMs === "number" &&
  "event" in value &&
  ("synthetic" in value
    ? typeof (value as { synthetic: unknown }).synthetic === "boolean"
    : true);

/**
 * Rebrand a deserialized `{ recordedAtMs, event, synthetic? }` payload; `null`
 * when the value is a bare event (including a non-boolean `synthetic`). This
 * is the only structural check; replay itself checks the runtime brand.
 */
export const parseRecordedEvent = (value: unknown): RecordedEvent<unknown> | null => {
  if (!hasPersistedEnvelopeShape(value)) return null;
  const synthetic = "synthetic" in value ? value.synthetic : undefined;
  return recordedEvent(value.recordedAtMs, value.event, synthetic === undefined ? undefined : { synthetic });
};
