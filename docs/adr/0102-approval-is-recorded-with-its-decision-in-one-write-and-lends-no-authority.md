# ADR-0102: Approval is recorded with its decision in one write and lends no authority

## Status
Accepted (2026-12-02). Amended by [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, #73): the persisted record binds its authority through `boundFromRecord`, held by lint. Amended 2027-01-02 (#237): an optional `actedBy` attribution sits beside the authenticated approver.

## Context

A HITL gate ([ADR-0060](0060-hitl-suspend-resume-primitive.md)) suspends a run until someone approves or rejects it. Approval reaches the host over two channels: `POST /runs/:runId/approve`, where the caller is a realm user, a team credential or the admin, and a Teams card click, where the caller is an Entra object id that `HITL_APPROVER_TEAMS` maps to teams. Before this decision the decision store held only the framework `HumanAction`. The approver existed only as the free-form `actor` string, and nothing tied a stored decision to who made it. Nothing audited refused or duplicate attempts either.

Delegated runs ([ADR-0095](0095-delegated-continuation-run-bound-custody.md), [ADR-0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md)) make this a security question. A run acts as its agent for `app` capabilities and on behalf of its initiator for `delegated` ones. An approver must not become the principal a gated step runs as (FR-025, AS-028). The approver also has to see whose authority the step will use before deciding. FR-028 asks for three things. The decision and its approver must be written in one atomic first-writer-wins write. Every attempt must be audited with its outcome. Both the review request and the accepted audit record must name the acting principal (AS-043).

Three more constraints apply. Teams redelivers activities, so the same click can arrive twice. A Teams clicker has no realm token, so it has no realm principal to record. The run record kept the initiator in `RunRecord.identity` and, after the authority work, in `RunRecord.authority` as well. Two persisted copies of the initiator could diverge.

## Options Considered

1. **Keep the approver in `HumanAction.actor`.**
   - Pros: no new types and no storage change.
   - Cons: the actor is a display string. It cannot carry an Entra principal, and it mixes display with identity. Code could read identity back from text a caller influenced.

2. **Write the decision, then the approver in a second write or an audit line.**
   - Pros: small change to the existing store.
   - Cons: a crash between the writes leaves an accepted decision with no approver, which FR-028 forbids. The audit log would hold the only copy, though it is a projection.

3. **Model the Teams approver as a `user` `AuthIdentity`.**
   - Pros: one authorization path, one approver shape.
   - Cons: `AuthenticatedUser.entra` is required, so this needs a fabricated realm principal. Nothing would then stop a card click from starting a run or being persisted as an initiator.

4. **Keep both `RunRecord.identity` and `RunRecord.authority`.**
   - Pros: no migration of record readers.
   - Cons: two persisted initiators that can diverge. The executor could rebuild authority from the wrong one.

5. **One channel-discriminated decision value in one conditional write, every attempt audited, one persisted initiator (chosen).**
   - Pros: the type system rules out an approver-less or channel-mismatched decision. Approval cannot change authority. Redeliveries are identified, and the acting principal is computed once.
   - Cons: more types, plus a checkpoint envelope that every run-store reader must parse (see Consequences).

## Decision

**A gate's decision is one channel-discriminated value, approver included, written whole by one first-writer-wins conditional create. Approval is recorded beside the run's authority and never feeds into it.**

- **Types** (`packages/host/src/hitl/types.ts`) are HITL-internal and not in a contract types file, because approvals lend no authority:
  - `ApproverRef` is `realm-user{realmSub, entra}`, `team{team}`, `admin` or `teams-user{aadObjectId: EntraObjectId}`.
  - `ApprovalChannel` pairs the first three only with `channel: "http"`, and `teams-user` only with `channel: "teams"` plus its `TeamsActivityId`.
  - `HitlDecision`, `ApprovalRecord` and the refused `UnauthorizedAttempt` are built over the channel. `DecideAttempt` is branded, so only `approvalAttemptOf` issues one, and only after `authorizeApproval` admits the caller. No unauthorized attempt reaches the store.
- **One write.** `resolvePending` (`packages/host/src/hitl/adapters/decision-store.ts`) serializes the whole `HitlDecision`. One `setNxIfPresent` publishes it: a `SET NX` guarded on the gate's pending marker, in one optimistic transaction. The result is `accepted`, `already-resolved{stored}` or `not-pending`. `parseStoredDecision` rejects as corrupt any stored value without an approver, with a mismatched channel, or holding a bare action. A corrupt decision never resumes a run.
- **Display is not identity.** `packages/host/src/hitl/human-review-hook.ts` sets the framework `HumanAction.actor` to `approverDisplayOf(approver)`. No code reads identity back from it.
- **Every attempt is audited.** `HitlRunService.recordApproval` (`packages/host/src/hitl/approve-run.ts`) serves both channels. Each attempt gets exactly one `hitl-decision` audit record, written after the store write and built by `approvalAuditOf`. The pure `classifyDecisionAttempt` (`packages/host/src/hitl/decision.ts`) names the outcome. It is `accepted` when this write won. It is `duplicate` for the same click: the same `teamsActivityId` on Teams, or the same approver and action over HTTP. Everything else is `not-pending`. A `canAccessDag` refusal or a click with no parseable object id is `unauthorized` and leaves the store untouched.
- **The acting principal is computed once.** `actingPrincipalOf` in `packages/host/src/hitl/run-view.ts`, the pure run view core that `runViewOf` also lives in, is the only `executesAsOf` call (`packages/host/src/domain/run-authority-views.ts`). It returns `app`, `delegating{onBehalfOf}` or `unbrokered`. That value goes unchanged to the review notification printed by the Teams card and webhook renderers, to `getRun`'s status-keyed `RunView` (the `GET /runs/:runId` review block and the approve response) and to the accepted attempt's audit record.
- **Approvals on the run record.** When the executor consumes a decision, `packages/host/src/hitl/run-store-job.ts` appends its `ApprovalRecord` (`approvalRecordOf`) to `RunRecord.approvals`. The append happens in the same lease-fenced checkpoint envelope `{checkpoint, approvals}` that advances the run past the gate. The decision record and `RunRecord.approvals` are authoritative. The audit log is a projection of them.
- **One persisted initiator.** `RunRecord.authority` replaced `RunRecord.identity`, and PersistedIdentity, toPersistedIdentity and toExecIdentity were deleted. The store holds the bare `RunAuthority`, parsed by `parseRunAuthority` (`packages/host/src/domain/run-authority-wire.ts`) in the run record codec both run stores import (`packages/host/src/hitl/adapters/run-record-codec.ts`). Where a `BoundAuthority` is needed, `boundFromRecord` derives it from `record.runId`, so a record cannot pair two run ids. *Amended 2026-12-08 (#73):* this first named boundAuthorityOf, which bound any `{ runId, authority }`. `boundFromRecord` now takes a `RecordedRun` (run id, DAG, owner team, authority). Only `parseRecordedMeta` in that codec mints that brand: it parses the store's own encoding of a record, and every record either run store holds is its value. What the brand proves is stated once, in its type doc ([run-authority-contract.ts](../../packages/host/src/domain/run-authority-contract.ts)). So a loose pair, or a record built anywhere but that codec, does not compile as one, and the contract-brand-single-minter-recorded-run lint rule refuses `as RecordedRun` elsewhere (ADR-0114's [rule table](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md#what-moved-from-convention-into-type-or-lint) lists the family). The executor builds its broker only from that derivation, through `withRecordedAuthority`.
- **The Teams approver is not an `AuthIdentity`.** `TeamsApprover` (`packages/host/src/domain/auth.ts`) carries only the parsed `aadObjectId` and `canRunDag`. It has no realm principal, so it cannot start a run or be persisted as an initiator. `canAccessDag` accepts it with the same predicate used for realm users. A missing or malformed `from.aadObjectId` gives an unknown approver, and the attempt is refused (fail closed).

## Consequences

**Positive:**
- An accepted decision without its approver cannot be represented or stored, and neither can an HTTP decision that names a Teams clicker.
- Approval cannot change a run's authority. Authority comes only from `RunRecord.authority`, and nothing derives it from an approver (FR-025).
- Approvers see the principal the step acts as, and the audit trail records it. Because `executesAsOf` has one caller, the views cannot disagree.
- Teams redeliveries are told apart from competing approvers, and refused attempts are audited.

**Negative:**
- The checkpoint key now holds an envelope, and every reader parses `approvals`. A malformed approval list makes the whole record corrupt.
- `duplicate` over HTTP compares approver and action by value. A second identical HTTP click by the same approver counts as a duplicate, not a new attempt.
- Audit is written after the store write, without a transaction, through `logWithoutThrowing` (`packages/host/src/diagnostic-logging.ts`) on the `audit` `LogPort`. A sink that throws is caught. One `[host diagnostic fallback] info hitl-decision …` line, carrying the record and the sink's error, goes to stderr, and a stderr failure is swallowed too. Each refusal is counted and announced ([0129](0129-a-refused-audit-write-is-counted.md)). The approve response still returns the decided outcome, and an accepted or duplicate attempt still wakes the run. A sink that drops records without throwing goes unnoticed. In both cases the attempt happened but is missing from the audit log. The decision store and run record stay the source of truth. If an attempt fails before its outcome is decided (clock, run load or store error), no audit record is written. One error line goes to `logger` instead, and the caller gets the `HostError`.
- The `RunRecord.identity` to `RunRecord.authority` change has no reader for records written in the old shape. Old records fail to parse as corrupt instead of being migrated.

## Amendment — `actedBy` attribution beside the approver (2027-01-02, #237)

An HTTP approval may carry optional `actedBy`, parsed by `parseActedBy` (trimmed, non-empty, at most 256 characters, no control characters). It is stored on the HTTP `ApprovalChannel` beside the authenticated `approver` (and in `ApprovalRecord`), persisted as an exact-optional field, and carried in the `hitl-decision` audit record. `deciderDisplayOf` uses it only for the framework `HumanAction.actor` display label (the card and framework event show it); authorization, duplicate comparison and the audit approver still use the verified identity. `POST /runs/:runId/cancel` takes the same optional `actedBy` and audits it beside the HTTP approver in its `hitl-cancel` record. See [ADR 0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md).
