# ADR 0144: A review gate can have its own deadline

## Status
Accepted (2026-12-31). Amends [0137](0137-a-review-nobody-decides-ends-its-run.md).

## Context

A review that nobody decides ends its run (ADR-0137), after `HITL_RUN_TTL_SEC`. That is one setting for every DAG on a host, seven days by default. An offer that is valid for an afternoon and a contract that can wait a week share it. The DAG's author knows which of the two it is, and could not say so. A yes on the sixth day then sends an offer that ended on the first.

## Decision

- **A gate can say how long it can be decided:** `decideWithinMs` on `createHumanReviewNode` and `withHumanReview`. It is parsed when the node is made: whole milliseconds, at least 1000. Anything else throws there, and a gate written without the helpers is refused with its DAG.
- **The shorter one counts.** `HITL_RUN_TTL_SEC` stays the operator's limit on how long a run may wait and its data is kept, so a DAG cannot raise it. When a gate asks for more, the host logs a warning once its review is asked for.
- **What happens at the deadline is ADR-0137's:** the run fails with `review-expired`, the owner team is told, a bot's card loses its buttons, and a decision made before the host closed the gate still counts.
- **The duration is stored with the parked run.** The multi-tenant supervisor decides whether a tenant needs a worker, and it has no DAGs. The host's own limit is not stored: a changed setting applies to runs already waiting, as before.
- **Everyone is told the same moment.** One function works it out, for the sweep, the list of open reviews, the run's status, the review as it is read, and the page. A card and a Telegram message say how long the review is open.

Letting the framework enforce it was the alternative. It has no clock running while a run is parked; whoever wakes the run decides. An instant instead of a duration would have had to be worked out in the slice, before the store stamps the moment the run parks.

A gate cannot say what happens at its deadline other than that the run ends. Approving by silence is what a review is there to prevent, and sending a reminder needs somebody to say to whom. Neither has been asked for.

## Consequences

- The host closes a review at its next sweep, up to `HITL_RECONCILE_INTERVAL_MS` late (30 seconds by default). A deadline of a few seconds is that imprecise.
- **A deadline changed in the DAG applies to the next review.** One that is open keeps its own, unless its run is sent back to the gate. It is not part of what a resume compares (ADR-0116).
- During a rolling update or after a rollback, an older host ignores the stored deadline. It keeps the review open for its own limit. If it writes that run's status, the deadline is gone.
- `GET /runs/:runId` and `GET /runs/:runId/review` have a new field, `openUntil`.

## Verified by

- `packages/framework/src/__tests__/human-review.test.ts` and `validate-dag.test.ts`: what is accepted, what throws, and what is refused with the DAG. `behaviour-manifest.test.ts`: a changed deadline is no change to a resume.
- `packages/host/src/hitl/__tests__/review-window.property.test.ts`: the end is never later than either limit, and is one of the two.
- `packages/host/src/hitl/__tests__/service.test.ts`: the run ends at its gate's deadline and not before, and the status, the list and the read name that moment.
- `packages/host/src/hitl/adapters/__tests__/run-executor.test.ts`: the deadline reaches the notification and the parked run from the DAG.
- `packages/host/src/hitl/adapters/__tests__/run-record-codec.test.ts`: it survives the store, and a record without one is read as before.
- `packages/host/src/adapters/__tests__/tenant-run-work.test.ts`: the supervisor starts a worker for it.
- `examples/hitl-smoke/verify-own-app.ts`: a review with a three-second deadline over a real host and Redis.
