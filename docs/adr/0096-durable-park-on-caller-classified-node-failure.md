# ADR-0096: Re-authorization parks the run at the node through a vendor-neutral framework seam

## Status
Accepted (2026-12-02). Amended 2026-12-14 (#77): a mapped child's parkable failure parks the root at the map node, and a fan summary is parkable only when every cause is. Amended 2027-01-02 (#233): a deterministic sibling wins the wave verdict over a retriable one, and a co-failed sibling without retry budget fails the retry — see the Amendments below.

## Context
A `user-delegated` HITL run continues on its initiator's behalf through run-bound custody ([ADR-0095](0095-delegated-continuation-run-bound-custody.md)). When Entra refuses a redeem, or custody is absent or expired while the run is live, the mint fails `authority-unavailable{reauthorization-required}` ([ADR-0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md)). The initiator can fix that by presenting fresh consent, so the run should wait for them at the failing node. It should not fail and start over, which re-executes and re-bills completed siblings (FR-017, FR-027, AS-034, AS-041).

In the framework, a non-retriable node failure is terminal. The run's checkpoint is the only place that knows the wave, the siblings that completed and the node to re-run, so the decision to wait must be made where the failure is recorded. The framework must stay vendor-neutral ([ADR-0032](0032-framework-independence.md), [ADR-0054](0054-capability-broker-port-passthrough.md)). It cannot know Entra, custody or re-authorization, only that a caller considers some failure remediable. A wave can also fail several nodes at once, and a resume must never retry a node that failed for a reason re-authorization cannot clear.

## Options Considered

1. **A vendor-neutral park seam in the framework (chosen)**
   - Pros: the decision is made where the failure is recorded. The phase machine stays pure and exhaustive. A resume re-runs only the parked node and its unfinished siblings. Callers that pass no predicate are unchanged.
   - Cons: adds a phase, an event and an outcome variant that every exhaustive consumer of `DagPhase` and `StatefulOutcome` must handle. The framework now carries a pause that its own callers never trigger.

2. **Host-only translation of a `failed` checkpoint into a resumable one**
   - Pros: no framework change.
   - Cons: the host rewrites framework phases from outside. It also breaks the terminal-failure guarantee that every reader of a `failed` checkpoint relies on.

3. **Settle the run `failed` and resume it as "failed-resumable"**
   - Pros: reuses the existing terminal path.
   - Cons: a terminal status that is not terminal contradicts `transitionRunStatus`. The terminal write releases custody, and a restart re-executes completed siblings.

4. **Park through the existing `awaiting-human` gate**
   - Pros: the durable suspend and resume already exist ([ADR-0060](0060-hitl-suspend-resume-primitive.md)).
   - Cons: that gate belongs to approvers. It carries a prompt and resolves through the decision store, so any approver could clear a re-authorization by approving it, which FR-025 forbids.

5. **Extend the custody window or run deadline instead of re-consenting**
   - Rejected: the custody cap is the delegation guarantee (FR-017). A re-authorization is fresh consent under a fresh window, and the run deadline never moves.

## Decision
**The framework parks a wave on a caller-supplied type guard, `DagRunOpts.parkOn`. Only the host's HITL executor passes one, and it parks exactly on `reauthorization-required`.**

Framework:
- `ParkOn<P extends FrameworkError> = (error: FrameworkError) => error is P` and `ParkedOutcome<P>` are defined in `packages/framework/src/dag-runtime/run-dag-stateful.ts` and exported from `packages/framework/src/index.ts`. `DagRunOpts<P>.parkOn` and `RunOptions<P>.parkOn` (`packages/framework/src/executor/run-dag.ts`) carry the guard. `StatefulOutcome<O, P>` and `WorkerJobOutcome<O, P>` gain `parked{nodeId, error: P}`.
- The park decision is made in one place: `waveFailureEvent` in `packages/framework/src/dag-runtime/wave-execution.ts`. A failure is parkable when it is non-retriable and satisfies the guard; retriable failures go through the retry machinery and the guard never sees them. If every failure in the wave is parkable, the event is `node-parked` at the first failure in wave order, and the others are recorded as `coFailedNodeIds`. Otherwise the event is `node-failed` with the first non-parkable error, so `parked` never holds a hard failure that a resume would retry. With no guard, nothing is parkable. A guard that throws makes that failure hard: it becomes a non-retriable `node-crash` at the failed node naming the throw and the failure being classified, so `executeWave` never rejects on a guard defect. Both consultations of the guard, this one and the re-check at the parked terminal, go through one total function, `parkVerdict` in `packages/framework/src/dag-runtime/park-verdict.ts`, so a guard that throws on the re-check fails the run with the same non-retriable `node-crash` at the parked node.
- LC-3 (`packages/framework/src/dag-runtime/transition.ts`) stays a pure reducer. `node-parked` takes `running`, `retrying` or `parked` to `parked{wave, nodeId, error}`. A re-park from `parked` repeats the prior state key, so the phase alone cannot tell two re-parks apart; the kernel's transition ordinal, persisted with every checkpoint and folded into each event's dedup key (ADR 0014), makes each re-park its own transition with its own key rather than a replay of the previous resume's. It merges the completed siblings' partial outputs and leaves the retry budget untouched, because a park is not a retry. `parked` accepts exactly the wave events, so `packages/framework/src/dag-runtime/executor.ts` resumes it the way it resumes `retrying`, minus the delay. `isHalted` in `packages/framework/src/dag-runtime/machine.ts` covers `parked` alongside `suspended`, and `DAG_PHASE_KINDS` (`packages/framework/src/dag-runtime/types.ts`) lists it.
- The outcome boundary (`packages/framework/src/dag-runtime/run-dag-stateful.ts`) calls the guard again as a separate narrowing step, not a second park decision: it is the only place `parked.error` is narrowed to `P`. If the guard no longer holds there, the result is an invariant violation attributed to the parked node, not a park. What a park then means is the entry's `PauseResolution`, the one policy the kernel applies at both pause terminals, `parked` and `suspended` ([ADR-0060](0060-hitl-suspend-resume-primitive.md)). `runDagStatefulOutcome` and `runResumableDagJob` over a durable `jobLike` pause (`pauseOnPause`): the root span closes cleanly and no run-end is emitted. Entries that cannot pause — the synchronous `runDag` and `runDagStateful`, a mapped child, and `runResumableDagJob` without a durable `jobLike` (whose pause would be acked and lost) — go through `runDagStatefulUnpaused` and fail closed (`failOnPause`): for a park the result is `err(error)`, the same as without `parkOn`; for a suspend it is the entry's cannot-pause invariant error. Either way the run's telemetry is closed as a failed run's, with a balanced run-start and run-end.

Host:
- `sliceRunOptions` (`packages/host/src/hitl/adapters/run-executor.ts`) alone passes `parkOn: isReauthorizationRequired`. That guard narrows to `authority-unavailable{cause: reauthorization-required}`, so `toSettledOutcome` reads `capability` and `reason` without re-testing or casting. No other cause parks, and sync runs fail 401.
- `packages/host/src/hitl/run-store-job.ts` parses a persisted `parked` checkpoint like a `failed` one. The LC-2 statuses `awaiting-reauthorization` and `reauthorized` (`packages/host/src/hitl/run-status.ts`), the notice, `POST /runs/:runId/delegation` and the fenced commit of record and custody are built on this seam. [ADR-0095](0095-delegated-continuation-run-bound-custody.md) records the custody side.

## Consequences

**Positive:**
- A re-authorized run resumes at the parked node. Completed siblings are not re-executed, and the park spends none of the node's retry budget.
- The framework knows nothing of Entra. `parkOn` is a general mechanism for any caller-classified remediable failure, and a caller that omits it gets exactly the behaviour it had before.
- Mixed waves fail closed. One hard failure fails the run with that error, so no remedy can lead a resume into a node that failed for another reason.
- The type guard makes the host's parked error statically typed, with no re-test or cast between the framework and the settle.

**Negative:**
- `DagPhase`, `DagEvent` and both outcome unions grew. Every exhaustive consumer and checkpoint parser must handle `parked`, including the host's phase parser map, and future consumers must too.
- A parked run holds its checkpoint and its custody until it is re-authorized or reconciliation expires it past the run deadline. The framework does not bound how long a park lasts; the caller does.
- Whether a run parks depends on a caller predicate. A predicate that changes between park and resume makes the outcome an invariant violation rather than a park. Only the re-check at the outcome boundary catches this.
- A synchronous or mapped-child run with `parkOn` still fails, as does `runResumableDagJob` without a durable `jobLike`. The seam pays off only on the durable `runResumableDagJob` path.

## Amendment — a mapped child's parkable failure parks at the map node (2026-12-14, #77)

**Status:** Accepted. Refines the Framework "entries that cannot pause" bullet and the final Negative bullet above; the decision itself is unchanged.

A mapped child never pauses and never parks: it runs with no root options, so it has no park predicate and no durable job on which a pause could be surfaced ([ADR-0086](0086-root-owned-mapped-child-execution.md)). But the failure it returns is the map node's failure, and the map node is an ordinary root wave node. The root therefore applies `parkOn` to the map node's error exactly as it applies it to any other node:

- **One child failed.** The fan returns that child's error bare (FR-004 identity, AD-6). The root's guard sees it; when the failure is non-retriable and the guard holds, the root parks at the map node with the child's error. The child itself does not enter `parked`.
- **Several causes.** The fan returns `fan-child-failed{primary, causes}` (ADR-0090, AD-6 precedence). The guard sees that summary. It is parkable only when every cause it carries is parkable and no refusal is attached, for the same reason a wave parks only when every failure is: a resume must never re-run a cause the remedy cannot clear. The host guard (`isReauthorizationRequired`) implements that rule: it accepts a summary only when `causes.kind === "secondaries"` and the primary and every secondary are `authority-unavailable{cause: reauthorization-required}`. A summary carrying a budget refusal is not parkable — re-authorization does not raise the ceiling, and the resume would refuse again. The host's park type therefore widens to the bare error or that refined summary, and `toSettledOutcome` reads `scope` and `cause` from the summary's primary.
- **Resume.** A park does not advance `freshnessExecutionEpoch`. The resumed map node is the same execution generation, so the fan replays every completion already saved at `dag@<mapNodeId>@<index>@<executionEpoch>` and dispatches only the indices without one. Siblings of the map node that completed in the parked wave are carried in `ctx.outputs` and are skipped; the park spends none of the map node's retry budget (the unchanged rule above).
- **Attribution.** The parked node is the map node. A bare child failure keeps its child-node attribution in its fields and its `node-error` event; a summary carries every child index and error in `primary`/`causes`. No new field is added to `ParkedOutcome`.
- **Limit, recorded not fixed.** A failed child invocation restarts at its child DAG's first node. A mapped child owns no durable checkpoint, and the framework reads no per-node child outputs — those are the write-only `CheckpointWriter` records with no reader ([#68](https://github.com/peterstorm/fugue/issues/68)). Child-level resumption is #68's territory. [#74](https://github.com/peterstorm/fugue/issues/74) owns any refinement of the `parked` error type.

This amendment changes the reading of the "entries that cannot pause — ... a mapped child ..." bullet only: a mapped child entry still fails closed if it is asked to pause. It does not alter the rejected options above.

## Amendment — deterministic siblings and exhausted co-failed siblings (2027-01-02, #233)

**Status:** Accepted. Refines the park verdict in the Framework bullet and the "Mixed waves fail closed" consequence above.

`waveFailureVerdict` (`packages/framework/src/dag-runtime/park-verdict.ts`) scans every failure in wave order. A hard failure — non-retriable and not accepted by `parkOn`, including a guard that throws — wins immediately as `node-failed`'s primary; a retriable sibling never hides it. If no failure is hard, the first retriable failure is primary (the retry machinery owns it), so the wave retries or fails through `handleNodeFailed`; `parkOn` is not consulted for it. A wave parks only when every failure is parkable.

A wave that fails with co-failed siblings carries their errors in `coFailedFailures`. `handleNodeFailed` fails the wave with `retry-exhausted` for a sibling that has no retry slot left rather than running it again under the primary's budget. `fan-child-failed` is non-retriable when any child failure in the summary is non-retriable, not only the primary.
