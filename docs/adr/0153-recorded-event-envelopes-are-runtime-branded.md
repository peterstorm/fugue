# ADR-0153: RecordedEvent envelopes are runtime-branded

## Status
Accepted (2027-01-02, issue #263). Amends 0008 and 0017.

## Context

`RecordedEvent<E>` was an unbranded interface `{ recordedAtMs, event, synthetic? }`.
`foldStep` (shared by `replayEvents` and the resume agreement proof) and the
BullMQ stream reader discriminated an envelope from a raw machine event by
shaping-sniffing those keys. A raw event that happened to carry `recordedAtMs`
(number) and `event` was silently unwrapped during replay; the narrowing was
documented and pinned, but it made replay depend on event payload shape rather
than provenance.

A compile-time brand cannot be carried through JSON persistence: the file
journal and Redis Streams store only the envelope fields. The brand therefore
has to be minted at every reader seam after deserialization, and checked at
runtime by the fold.

## Decision

**`RecordedEvent<E>` is nominally branded in the type system and runtime-branded
by a module-private WeakSet; only envelopes minted by `recordedEvent` (or a
reader's `parseRecordedEvent`) are unwrapped during replay.**

- `packages/framework/src/state-machine/recorded-event.ts` owns the interface
  (with a type-only unique-symbol brand), `recordedEvent(recordedAtMs, event,
  { synthetic? })`, the runtime `isRecordedEvent` brand check, and
  `parseRecordedEvent` for the persisted `{ recordedAtMs, event, synthetic? }`
  shape. The brand is invisible in the object shape, so stored JSON is
  byte-identical; `recordedEvent` is exported from `@fuguejs/framework` for
  custom adapters and fixtures.
- Every envelope producer/reader mints branded envelopes: `createInMemoryJob`,
  `adaptBullMQJob`, `readFileEvents`, and the BullMQ stream reader
  (`parseEnvelope`). The stream reader's legacy fallback and malformed-entry
  branches still re-envelope with the entry ID; only the persisted-shape check
  stays structural, and it immediately mints the brand.
- `foldStep` checks the runtime brand; an unbranded object shaped like an
  envelope reaches `machine.transition` unchanged. `replayEventsUntil` and
  `replayEventSlice` accept only `RecordedEvent<unknown>[]` and keep their
  timestamp filtering.
- `FRAMEWORK_VERSION` bumps from `"2"` to `"3"` (ADR-0017) to mark the replay
  semantics change; checkpoints stamped `"2"` are refused on resume.
- ADR-0008's reader returns branded envelopes; deserialization boundaries parse
  before rebranding, never trust an untyped caller's cast.

## Consequences

**Positive:**
- A raw machine event whose payload resembles an envelope is never silently
  unwrapped; `foldStep`'s ambiguity is gone and the runtime brand fails closed
  for forged or serialized-but-not-rebranded objects.
- The file and BullMQ readers share one branded constructor and one persisted
  parser, so a new reader seam cannot return a structurally typed envelope.
- Persisted event JSON and the public field shape are unchanged; only the
  compile-time type and runtime brand are new.

**Negative:**
- Manual construction `{ recordedAtMs, event } as RecordedEvent` is no longer
  valid; callers mint via `recordedEvent` or read through an adapter. This is a
  public type-surface break, which is why the framework version bumps.
- The WeakSet is module-instance-scoped: an envelope minted by a duplicated
  copy of the module fails the brand check and is treated as raw. Suspect two
  live copies before suspecting corruption.
- `FRAMEWORK_VERSION = "3"` makes every `"2"` checkpoint unresumable until
  drained/recreated; upgrade guides must call that out.
