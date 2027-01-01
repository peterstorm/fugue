# ADR 0137: A review nobody decides ends its run, and says so

## Status
Accepted (2026-12-30). Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0131](0131-the-owner-team-hears-of-a-run-that-failed-after-review.md). Amended by [0144](0144-a-review-gate-can-have-its-own-deadline.md): a gate can ask for a shorter window.

## Context

A run that waits for a review was kept in Redis for `HITL_RUN_TTL_SEC`, seven days by default, and nothing else limited the wait. Redis forgets an expired key without telling anyone. So a run that nobody decided on disappeared: `GET /runs/:runId` answered 404, the review card still showed Approve and Reject, and a click on it was refused as if the person had no right to approve. No log line, no message to the owner team. Measured on a real host with the shortest window it accepts, one minute.

The team that owns such a run believes that it still waits, or that somebody dealt with it.

## Decision

- **A review is open for `HITL_RUN_TTL_SEC` from the moment its run parks.** Then its run fails with a new error kind, `review-expired`. Nothing after the review runs.
- **The run is kept one day longer than its review is open.** That leaves a host that was down when the review closed a day to come back and end the run. What the run keeps in Redis gets the longer TTL: its record, checkpoint, decision, card positions and spend. A delegated credential in custody keeps its own, shorter expiry.
- **A closed review is work.** The sweep every `HITL_RECONCILE_INTERVAL_MS` wakes the run, and on a multi-tenant host the supervisor starts a worker for it if the tenant has none (ADR-0135).
- **A decision made in time still counts.** The gate is closed first: its pending marker is removed, after which no decision can be recorded. Then the host looks for a decision. If there is one the run resumes on it, however late. If there is none the run ends. So a click is either accepted and acted on, or told that the review is no longer open. The status machine lets a waiting run fail for this reason and no other.
- **Everyone who was asked is told.** The owner team gets the failure notice of ADR-0131, worded for this case. A bot's card loses its buttons and says that nobody decided in time. The review card says from the start how long it can be decided.
- **`review-expired` is a settled answer: 403 with a message, never counted against the circuit breaker**, as `rejected` is.
- **A run whose record is gone before it ended is logged.** With the extra day this takes an outage of more than a day, an eviction or a manual delete. The sweep that removes it from the list of active runs is the only thing that can still notice.

Closing the review earlier and leaving the TTL alone would have kept the retention as it was. It would also have taken a day from the reviewers of every host, on a setting that says seven.

## Consequences

- **A run's data is kept a day longer:** `HITL_RUN_TTL_SEC` plus one day from the last write. A host with a retention limit lowers the setting by a day.
- **A changed setting applies to runs already waiting.** The deadline is worked out from the setting, not stored with the run. After it is lowered, a review closes earlier than its card said; after it is raised, a run already waiting keeps its old TTL and may be gone, and logged as lost, before the new deadline. *Amended by ADR 0144 (#232):* a parked run stores its effective window, so a changed setting applies to the next review.
- A run that waited on an older host keeps the TTL it was given there. If nobody decides on it and the setting is unchanged, it still disappears at about the moment its review closes, but the host now logs it.
- After a rollback, an older host cannot read a run that ended `review-expired`. A poll for it is an error until the record expires. Nothing else is affected.
- The wait starts again when a run reaches its next review, or comes back to the same one.
- `FrameworkError` has a new kind and `ReviewNotification` a new field, `openFor`. Code that matches every kind has to handle it.
- An approval says nothing about whether the output is still true. A DAG that acts days later on what a reviewer saw still has to check that itself.

## Verified by

- `packages/host/src/hitl/__tests__/review-window.property.test.ts`: the review is open for exactly its window, and the run outlives it.
- `packages/host/src/hitl/__tests__/service.test.ts`: through the real kernel, the run ends at the instant the window closes and not before, its team is told once, a decision made in time still completes the run, and a failure half way is finished by the next pass.
- `packages/host/src/hitl/adapters/__tests__/redis-stores.test.ts`: a decision racing the close is either accepted and found, or refused and absent; a lost run is logged.
- `packages/host/src/adapters/__tests__/tenant-run-work.test.ts`: a closed review makes its tenant need a worker.
