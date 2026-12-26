# ADR-0130: The framework API says what it relies on

## Status
Accepted (2026-12-26). Closes the API items deferred in issue #74. Amends [0014](0014-idempotent-appendevent.md), [0021](0021-single-path-runtime.md) and [0060](0060-hitl-suspend-resume-primitive.md).

## Context

Six rules of `@fuguejs/framework` lived in comments, in one caller, or nowhere. A caller could break each without a compile error: park a run on an error a retry would clear, compare two equal authority drifts and find them different, drive the kernel with a dedup key the file journal refuses, or resume one run from another run's checkpoint. Fixing them changes public types, so they waited for a release that may break source.

## Decision

- **A run parks only on a non-retriable error.** `DagPhase` `parked` and the event `node-parked` carry a `NonRetriableError`, which only the guard `isNonRetriable` gives. `parseDagCheckpoint` refuses a stored `parked` phase with a retriable error. Whether the caller's `parkOn` accepts the error cannot be stored, so the outcome boundary still asks it again ([0096](0096-durable-park-on-caller-classified-node-failure.md)).
- **An `authority-changed` failure has one form.** `authorityChangedError` sorts the changes by capability, then by change, and drops repeats. The issue asked for one entry per capability. That would lose information: one capability can change both its grant and its resource. A stored failure in another order is read as the canonical one.
- **The kernel's own dedup key is a digest.** `runStateMachine` without `computeDedupKey` uses `sha256DedupKey`, which moved into the kernel, instead of the raw preimage. The raw form holds a `|`, so every file-backed caller had to know to replace it. The earlier reason for leaving it out, no `node:crypto` in the kernel, protected no runtime this package supports.
- **Ordinal and seed errors are typed.** `parseTransitionOrdinal`, `parseCheckpointTransitions` and `parseJobSeed` return a `kind` and a `message` where they returned a string. `parseJobSeed` keeps checking shapes its type forbids, because a seed can be a stored value.
- **Pausing needs a job.** The kernel entry that returns a pause, `runDagStatefulOutcome`, requires `jobLike` in its type. It used to pause into a job of its own that nobody could resume, and only one of its callers checked first.
- **`resume.runId` must be the run's own id.** It was required and never read. A resume continues one run: its records, and the finished items of a map, are looked up under the run id. Under another id a map runs its finished items again. Idempotency keys do not depend on the run id ([0118](0118-an-effect-says-what-happens-when-it-runs-twice.md)). The id is the caller's statement; nothing in the checkpoint proves it. `runDag` now refuses the mismatch before any node runs. The separate resume function, which only forwarded to `runDag`, is gone.

## Consequences

- Source breaks for code that builds a `parked` phase, a `node-parked` event or an `authority-changed` cause by hand, that reads the error of an ordinal parser as a string, or that calls the removed resume function. The changelog says what to write instead.
- A caller that used `resume` to start a new run from an old checkpoint is refused. Such a run finds none of the first run's records, and a map in it repeats items that had finished.
- If a later release makes an error kind retriable, a run already parked on that kind is refused as corrupt. Such a release needs a migration.
- Code that drives `runStateMachine` directly over a durable job, with no `computeDedupKey`, gets different keys. A process that died between append and checkpoint under the old version and resumes under this one logs that one event twice. DAG runs always used the digest and are not affected.
