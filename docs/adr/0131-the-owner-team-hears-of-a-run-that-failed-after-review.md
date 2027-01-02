# ADR 0131: The owner team hears of a run that failed after review

## Status
Accepted (2026-12-28). Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md). Amended 2027-01-02 (#237): a rejected run also polls its structured `rejectionReason` and `endedAtMs`, and a reject may carry no reason.

## Context

A reviewer approves a run in Teams, the card says "Approved by …", and the run then fails: a database is away, or the DAG was changed while the run waited. Only the operator log and `GET /runs/:runId` said so. The reviewer had every reason to believe that the work was done.

The reverse was missing too. A rejected run polls `failed` with kind `rejected`, and ADR-0112 classed that with crashes: the message was `An unexpected error occurred`. The reviewer's reason was in the operator log only, where whoever started the run could not read it.

## Decision

- **A run that failed once it had reached a review sends one notice to its owner team**, over the same transport and to the same channel as its review card. It names the DAG and the run, and gives the error kind and message that the status poll gives, no more.
- **"Reached a review" is read from the run's record** once it has settled: a decision is recorded on it, or its checkpoint stands at a gate. The second case covers a run that was approved and then refused before it read the approval, such as when its DAG changed. It also covers a run whose card never got through, which stops at its gate too: the team should have had a review and gets a failure. A checkpoint that cannot be read counts as well.
- **The notice does not claim that anyone approved.** The whole channel reads it, and a run can also fail before anyone decides. It says that an approval, if there was one, did not complete the run, and that some steps may already have taken effect.
- **A rejected run sends no notice.** The reviewer who ended it knows.
- **`rejected` is a settled answer: 403, never counted against the circuit breaker**, with the message `A reviewer rejected this run: <reason>`. It is no longer logged as `hitl: run failed`, because nothing failed.

One function sends the notice after every way a run can end, instead of each failing path sending its own. The cost is one more read of the record for each run that did not complete.

## Consequences

- Delivery is best effort. A refused delivery is logged as `hitl: failed-run notice delivery failed` and not tried again. A host that stops between settling the run and sending the notice loses it. So does a settling write that landed while its reply was lost: the retried pass finds a finished run and leaves it alone. Neither is logged as a lost notice. The status poll stays the source of truth.
- Whoever may poll a run can read the reviewer's reason. Those are the run's own team and the admin, but a reviewer should know that the reason is not private to operators.
- The review card itself does not change when the run fails: it still says who approved it.
- `RunNotification` has a third variant, `run-failed`. A custom notifier that matches on `kind` has to handle it.

## Verified by

- `packages/host/src/hitl/__tests__/run-notices.test.ts`: which failed runs give a notice, over any mix of recorded decisions and checkpoints.
- `packages/host/src/hitl/__tests__/service.test.ts`: a failure after an approval (through the real kernel), a resume that is refused or throws (the resumed slice is faked) and a corrupt checkpoint each send one notice; a run that never reached a review, a completed one and a rejected one send none; a refused delivery changes nothing.
- `packages/host/src/__tests__/domain/framework-error-disclosure.property.test.ts` and `packages/host/src/__tests__/acceptance/run-failure-disclosure.acceptance.test.ts`: the reason reaches the poll, and a crash's detail reaches neither the poll nor the notice.

## Amendment — Structured rejection reason (2027-01-02, #237)

`GET /runs/:runId` adds `rejectionReason` beside the prose message: the raw reason for `failed`/`rejected`, `null` when the reason is empty, absent otherwise; and `endedAtMs` for every ended run. `POST /runs/:runId/approve` with `decision: "reject"` and no reason records `reason: ""` instead of refusing the request. The reviewer's reason still reaches whoever may poll the run, and a rejected run still sends no failure notice. See [ADR 0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md).
