# ADR 0014: Idempotent `appendEvent` via deterministic dedup keys

**Status:** Accepted (key derivation amended 2026-12-03: see "Transition ordinal")
**Date:** 2026-05-10
**Spec ref:** FR-005 (checkpoint-after-transition), FR-048 (event log)
**Related:** ADR 0006 (`JobLike` minimal write-side), ADR 0008 (event envelope)
**Plan:** `docs/plans/2026-05-10-pr-review-remediation-followup.md` (wave 4.2)

## Context

The runner persists each successful transition in two steps:

```ts
await job.appendEvent(event);
await job.updateData({ state, context });
```

A worker crash between the two writes leaves the durable state at the *prior* state while the event log already records the transition. When the queue retries the job, the runner re-derives the same transition (same prior state, same executor output, same event) and calls `appendEvent` again — producing a *duplicate* event in the log.

Until this ADR, the runner accepted that duplication and documented "at-least-once event delivery" as a contract. Replay consumers had to tolerate duplicates. That was a documented hole in the audit trail.

## Decision

Make `appendEvent` idempotent on a **deterministic per-transition key**. The runner stamps each call with a key derived from inputs that survive the crash (the prior state's serialization, the per-state attempt counter visible at that point, and the event's discriminator). Adapters dedup against the most recent stream entry's key; if it matches, the second call is a no-op.

```ts
appendEvent(event: unknown, dedupKey?: string): Promise<void>;
```

`dedupKey` is optional for back-compat. Adapters that don't support dedup ignore it (and accept the at-least-once window as before).

### Key derivation (original, superseded 2026-12-03)

```ts
const dedupKey = sha256(`${prevStateKey}|${attemptNumber}|${eventTypeOf(event)}`).slice(0, 16);
```

- `prevStateKey` — `JSON.stringify(prevState)` already computed by the runner.
- attemptNumber — the runner's per-invocation retry counter for the prior state key, defaulting to 0. Best-effort: on a clean crash with no prior in-invocation retries on this state, the post-crash invocation re-derives the same number (0) and the dedup hits. With prior retries, the post-crash counter resets and the dedup may miss — duplication is then no worse than the pre-ADR behavior.
- `eventTypeOf` — the event's `type` field (the discriminator on `DagEvent` / `Event`); falls back to `"<event>"` for events without one.

16 hex chars (8 bytes) is enough to avoid collisions within a single job's stream.

### Adapter contract

- **In-memory** (`createInMemoryJob`) — track the last seen `dedupKey`; if the next call matches it, skip the push. Older keys are not remembered; the runner only re-derives the *most recent* transition.
- **BullMQ** (`adaptBullMQJob`) — before the `XADD`, do `XREVRANGE +/- COUNT 1` and inspect the most recent entry's `dedupKey` field. If it matches, no-op. Otherwise `XADD` with `dedupKey` as an extra field. BullMQ's per-job lock guarantees no concurrent appends from other workers, so the read-then-write is race-free in practice.

### Reader compatibility

`createRedisStreamReader` decodes by indexing `payload`; the new `dedupKey` field is simply ignored. Pre-ADR streams (no `dedupKey` field on entries) read identically.

## Consequences

- **Audit trail integrity**: replay-to-timestamp queries no longer see duplicate transitions in the common crash-resume path.
- **At-most-once for the dominant case**: clean crash with no prior in-invocation retries on the failing state.
- **At-least-once tail**: when a transition crashed *after* a series of retries on the same state, the post-crash invocation may emit a duplicate event with a different `dedupKey`. This is acceptable — pre-ADR behavior was always at-least-once; we strictly improve.
- **Adapter contract widened**: `JobLike.appendEvent` accepts an optional second arg. Existing callers passing only `event` continue to work; existing implementations that ignore the extra arg continue to work but lose the dedup benefit.

The previous "at-least-once" docstring on `runner.ts` is removed.

## Transition ordinal (2026-12-03 amendment)

### The defect

The original key's attempt component was a counter the runner kept per run
call. Every call (a queue retry, a HITL resume, a park resume) restarted it
at 0. A resumed slice whose prior state key and event type repeated an
earlier slice's therefore re-derived that slice's key, and an adapter that
dedups on the key dropped a real event. The concrete losses: the second
consecutive re-suspend's `human-suspend` (`suspended → suspended`), a re-park
(`parked → parked`), and a HITL reroute that re-entered a gate already
passed in an earlier slice. The in-memory job remembers every key it has
seen, so it dropped these even when other events came between.

### Decision

Every checkpoint persists a **transition ordinal**: the number of transitions
the run has committed. It is a kernel concept owned by the state machine
(`TransitionOrdinal` in
`packages/framework/src/state-machine/transition-ordinal.ts`), a brand that
only `parseTransitionOrdinal` mints: a non-negative safe integer. The
checkpoint shape is `KernelCheckpoint<S, C> = { state, context, transitions }`
(`packages/framework/src/state-machine/types.ts`); `JobLike.data` returns it and
`JobLike.updateData` takes it.

For each transition the runner (`packages/framework/src/state-machine/runner.ts`):

1. reads `transitions` from the checkpoint it resumed from;
2. derives `dedupKey = computeDedupKey(transitions, prevStateKey, event)`;
3. appends the event with that key;
4. writes the post-transition checkpoint with `transitions + 1`
   (`nextTransitionOrdinal`, which throws a `RangeError` past the largest safe
   integer).

A crash between steps 3 and 4 leaves the checkpoint at the old ordinal, so the
retried slice re-derives exactly the key it already appended and the adapter
skips it. No two committed transitions of one run share an ordinal, so no two
share a key, whatever slice they ran in. The per-invocation counter and its
attempt component are gone; the runner still classifies retries for trace
emission, through the machine's `isRetryTransition` or the state-key
self-loop.

### Preimage

`transitionDedupPreimage(ordinal, prevStateKey, event)` builds
`<ordinal>|<prevStateKey.length>:<prevStateKey>|<eventType>`. The ordinal is
decimal digits and cannot contain `|`; the length prefix fixes where the state
key ends, so a state key or event type containing `|` or `:` cannot
impersonate another split. Distinct triples therefore never share a preimage
(a fast-check property in `packages/framework/src/__tests__/transition-ordinal.test.ts`).
`sha256DedupKey` (`packages/framework/src/state-machine/dedup-key.ts`) digests
the preimage to 16 hex characters. It is the kernel's default since
[ADR 0130](0130-the-framework-api-says-what-it-relies-on.md); before that, a
kernel run with no `computeDedupKey` used the preimage itself.

### Legacy checkpoints

A checkpoint written before the ordinal existed has no `transitions` field.
Every wire boundary (`parseCheckpointTransitions`: the BullMQ job, the file
job and its checkpoint record, the file resume proof, the host run-store job)
reads an absent field as 0 and refuses a present one that is not a non-negative
safe integer; a present `undefined` is refused, never defaulted. Reading a
legacy run at 0 cannot make it collide with its own earlier events. Every new
preimage starts with the ordinal's digits, while every old preimage started
with the prior state key, and every DAG machine state key starts with a letter
(its phase kind). For any other machine whose state keys hold no `|`, the old
preimage's second field was the attempt's digits only, while the new one's
second field always holds the `:` after the length prefix. The old and new key
spaces are disjoint before hashing.

### Adapter contract (amended)

Every adapter persists the ordinal with the checkpoint and restores it on
resume: the in-memory job and queue, the BullMQ job and queue adapter, the file
job and checkpoint record, the DAG persistence wrapper, and the host run-store
job. A queue `enqueue` is a fresh run and writes no ordinal, so its first
slice starts at genesis. The file backend's resume
(`packages/framework/src/file/resume.ts`) takes the ordinal from the event log,
not the checkpoint: the log is authoritative and the checkpoint may lag
(ADR 0077), so the resumed ordinal is the number of committed records. A
checkpoint whose recorded ordinal exceeds that count is `checkpoint-corrupt`.

### Consequences of the amendment

- Dedup is now exact across slices, not best-effort: the at-least-once tail
  the original key accepted is closed for any deterministic executor.
- `KernelRunOpts.computeDedupKey` changed signature to
  `(ordinal, prevStateKey, event)`. The DAG phases `suspended` and `parked`
  lost the counter field that briefly worked around the defect in the phase
  itself (ADR 0060, ADR 0096).
- Residual: after a crash between append and checkpoint, a non-deterministic
  executor can produce a different event at the same ordinal. Its key differs,
  so the log keeps both records. The file resume proof does not insist that
  the ordinal equal the log length for that reason; it only bounds it.

## Status of the predecessor caveat

ADR 0006 frames `JobLike.appendEvent` as a minimal write-side primitive. The optional `dedupKey` is additive — it does not introduce a read API or query surface. The minimal-write-side principle holds.
