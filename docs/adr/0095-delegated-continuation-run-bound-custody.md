# ADR-0095: Delegated authority is established eagerly at admission and continued through write-once, Redis-held custody

## Status
Accepted (2026-12-02). Amended by [ADR-0106](0106-a-delegated-capability-requests-exactly-the-permissions-its-catalog-entry-names.md): on-behalf-of and refresh request the capability's permissions, never `<resource>/.default`. Amended by [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, #73): the successor table is a type, and an unopenable custody record answers `custody-unopenable`.

## Context

A `delegated` capability ([ADR 0094](0094-per-capability-authority-mode-no-user-exchange.md)) acts on behalf of the run's initiator: Entra
authorizes the user through the agent identity. The run has to keep that
authority for its whole life. A synchronous run lives for its DAG timeout. A
HITL run can be suspended at a gate for up to `HITL_RUN_TTL_SEC` (7 days by
default) and resumed by an approver, who cannot present the initiator's token.
An Entra access token lasts about an hour.

The constraints are these. The raw user token must be touched once and never
persisted (FR-017, FR-023). Only an agent-bound, encrypted credential that can
be revoked may be held (AS-026, AS-027). A failed delegation must never fall
back to `app` authority (FR-010). Revoking a user must take effect on a running
run. No held credential may outlive its run.

The earlier design rotated the refresh credential on every redeem. Rotation
needed a generation fence, a compare-and-swap, a pending-write flush and a
single writer per run. It rested on a wrong premise: Entra does not revoke a
confidential client's refresh credential when it is redeemed. The
confidential-client refresh lifetime (90 days) is also longer than any custody
cap. The user decided write-once custody (D1), Redis everywhere (D2) and the
revocation semantics (D3) at design review.

## Options Considered

1. **Eager on-behalf-of at admission, write-once sealed custody in Redis (chosen)**
   - Pros: the user token is dropped once establishment returns. The run can be
     resumed by anyone, because nothing at resume needs the user. Entra decides
     at every redeem. There are no concurrent writers, so the custody cell needs
     no fence or serialization.
   - Cons: a refresh credential sits in Redis, sealed, for up to the cap. Every
     delegating run pays one on-behalf-of exchange at start, even if it never
     reaches a delegated node.

2. **Rotate the refresh credential on every redeem (loop-backs 5 to 10)**
   - Pros: the stored credential changes on every use.
   - Cons: no security gain, because Entra does not invalidate the old credential.
     It needs a generation fence, a compare-and-swap, a pending-write flush and a
     run-level single-flight, so contention becomes a source of failures.

3. **Lazy on-behalf-of at first delegated use**
   - Pros: no exchange for a run that never delegates.
   - Cons: the raw user token would be held until first use. A HITL gate before
     first use makes the run unresumable.

4. **The approver re-presents a token at resume (clarify Option B)**
   - Cons: the approver is not the initiator, and the approval channel cannot
     carry a user token. Rejected in clarify.

5. **Hold only the access token**
   - Cons: it expires in about an hour, far less than the 7-day suspension
     window.

6. **An in-memory production custody store when Redis is not wired**
   - Cons: production always has Redis (`REDIS_URL` is required). A second
     production store would be a second set of semantics to keep correct.

## Decision

**Admission yields `user-delegated-pending{grant}`; one on-behalf-of exchange
establishes custody before execution; the sealed refresh credential is written
to Redis once, never rotated, redeemed through the agent identity, and released
by one lifecycle owner at every run ending.**

- **One bracket owner.** `createRunAuthorityLifecycle`
  (`packages/host/src/adapters/run-authority-lifecycle.ts`), built once by
  `composeRunAuthorityWiring`
  (`packages/host/src/adapters/run-authority-wiring.ts`), owns the span from
  establishment to release. It alone holds the store's `delete`,
  re-establishment and `capabilityAuthority.forRun` (INV-4, INV-6, INV-7). Each
  sibling gets a narrowed view: the sync route (`packages/host/src/http/handlers/run-dag.ts`)
  gets `withEstablishedAuthority`; `packages/host/src/hitl/service.ts` gets
  `Pick<RunAuthorityLifecycle, "establishForRecord" | "endRun" | "reauthorize">`;
  `packages/host/src/hitl/adapters/run-executor.ts` gets `withRecordedAuthority`. The release
  cause is `releaseCauseOf` (`packages/host/src/domain/custody-release.ts`) of the observed
  ending, never a caller's choice. Release is unconditional and idempotent.
- **Establishment** (`establishDelegation`, `packages/host/src/adapters/delegation-establishment.ts`).
  It gates the agent's delegated capabilities, mints the realm assertion and
  makes one on-behalf-of exchange with `offline_access`. It then reads the clock
  once (`t`, after the exchange, IN-3) and opens the window
  `openDelegationWindow(t, window, max)`. The refresh credential is sealed with
  `CustodyCipher.seal(custodyBindingOf(bound), ...)`
  (`packages/host/src/adapters/custody-cipher.ts`, AES-256-GCM under `DELEGATED_CUSTODY_KEYS`).
  The returned `SealedFor` carries its binding (run id, agent client, `oid`,
  `tid`, custody expiry), and that binding is the AAD. The LC-1 `establish`
  guard runs before `put`. Establishment has no compensation of its own: any
  `Err`, an ambiguous `put` included, returns to the lifecycle, which releases
  and refuses. The user token is a `RedactedSecret`, dropped on return.
- **Written once, never rotated (D1).** The Redis store
  (`packages/host/src/adapters/delegated-custody-store-redis.ts`) keys the record
  `fugue:<tenant>:authority:custody:<runId>`. `put` is `SET NX` with the TTL
  `custodyTtlSecOf(expiry, now)`. `redeemDelegation` returns only the access
  credential and drops any returned refresh credential unread. Execution's only
  custody write is `revoke` after Entra refuses a redeem, guarded on the exact
  bytes the read returned.
- **Redis everywhere (D2).** Sync and HITL runs both use the Redis store. The
  in-memory store is a test fake only
  (`packages/host/src/__tests__/fixtures/delegated-custody-store-fake.ts`).
- **Expiry (INV-8).** `custodyExpiryFor(now, max, runDeadline)` = min(now + max,
  run deadline), owned by `packages/host/src/domain/delegated-custody.ts`. `max` comes from
  `DELEGATED_CUSTODY_MAX_SEC`, or min(604800, `HITL_RUN_TTL_SEC`) when unset,
  and `custodySecondsOf` refuses a value above `HITL_RUN_TTL_SEC`, failing
  the boot (config's identity leg plan). The run
  deadline is `t` + the DAG timeout or HITL `runTtl`. It is set only by
  `openDelegationWindow` and stored in the run's `DelegationWindow`. A
  re-authorization is fresh consent: `renewDelegationWindow` re-derives the
  expiry from its own `now` and copies the deadline, which is never extended.
  `parseDelegationWindow` refuses a stored expiry past the deadline.
- **Redeem.** The stateless custody cell (`packages/host/src/adapters/run-custody-cell.ts`) runs
  the effects named by the pure `beginRedeem`/`decideRedeemStep` table through
  the agent identity, with no `app` fallback. The table is a type, CT-3's
  `RedeemSuccessorTable`, and `decideRedeemStep` returns exactly its entry, so
  the cell handles each successor by type (amended 2026-12-08, #73; see the
  amendment below). If the expiry has passed, the
  result is `reauthorization-required{custody-expired}` with zero reads. A
  missing record answers `custody-absent`. An unopenable one (dropped kid,
  tampered ciphertext, AAD mismatch) answers `custody-unopenable` (amended
  2026-12-08, #73, [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md);
  it first answered `custody-absent` too, and only the log told them apart).
  The cipher's `unopenable` carries no detail, by design. An unopenable record
  also emits a `custody-unopenable` event with the run id and the record's
  kid, which the cell logs at warn level through `LogPort`, so the operator
  can tell a retired key from tampering; a missing record logs nothing. The
  persisted outcome (the sync run's failure, a HITL run's
  `awaiting-reauthorization{reason}`) names the reason. Re-authorization
  treats both alike: it replaces custody without opening the old record. An
  Entra refusal moves the record to `revoked` and the result is `refused`.
- **Revocation is Entra's, per refresh (D3).** A disabled account, Conditional
  Access (sign-in frequency included) and Graph revokeSignInSessions refuse a
  refresh. A password change or reset does not revoke a confidential-client
  refresh credential. The operator cut-offs are: disable the user, revoke
  sign-in sessions, or end the run (a rejecting approver, or eviction at its
  TTL).
- **Re-authorization** (AD-13, [ADR 0096](0096-durable-park-on-caller-classified-node-failure.md)): a parked HITL run re-establishes
  custody through the lifecycle's `reauthorize`. The re-authorized record and
  its custody are written in one commit fenced on the record's bytes
  (`createReauthorizationCommit`). The commit takes the whole `Reestablished`
  as its proof; its pure decision, `decideReauthorizationCommit`
  (`packages/host/src/domain/port/delegated-custody-store.ts`), takes only
  what it reads of it, the bound's run id and the held custody (amended
  2026-12-08, #73; see the amendment below). It answers in domain terms: the
  record version replaced, the record's bytes and the custody's, each with its
  lifetime. The Redis commit names the keys and writes them in one
  transaction; the in-memory run store applies the same decision to its maps
  (amended 2026-12-26, #75).

## Consequences

**Positive:**
- The user token never leaves admission and establishment. Only ciphertext,
  bound to one run, agent, user, tenant and expiry, is ever stored.
- The cell has no writer contention: no fence, no generation, no
  single-flight. Concurrent redeems read the same record.
- Every redeem outcome is a row of a pure table and is property-tested without
  fakes.
- Custody cannot outlive its run record. Expiry ≤ deadline ≤ the record TTL,
  and tenant purge reclaims `fugue:<tenant>:*`.
- A new run ending is a new `SyncRunEnding` or `HitlRunEnding` variant, and the
  exhaustive `releaseCauseOf` must handle it.

**Negative:**
- A sealed refresh credential valid for up to 90 days at Entra is held for up to
  the cap. A leak of both Redis and `DELEGATED_CUSTODY_KEYS` exposes it until
  Entra-side revocation.
- A password reset does not stop a running delegated run. Operators must use
  the documented cut-offs, and the runbook and the doc-lint must say so.
- Each delegating run makes one on-behalf-of exchange at start, even if it
  never reaches a delegated node.
- If a `revoke` write fails, the ciphertext stays until its TTL. The result is
  still `refused`, and the next redeem is refused by Entra again.
- Delegated continuation depends on Redis availability. A Redis outage fails
  establishment and redeem as `unreachable{custody-store}`.
- Key rotation keeps each retired kid in the keyring until the custody max has
  passed. A record whose kid was dropped cannot be opened and needs
  re-authorization; it answers `custody-unopenable`, and the warn log names
  its kid (amended 2026-12-08, #73).

## Amendment (2026-12-08): the successor table is a type, and pure decisions take what they read

A contract revision of CT-3 (`packages/host/src/domain/delegated-custody-contract.ts`,
[#73](https://github.com/peterstorm/fugue/issues/73)). Behaviour is unchanged.

- **The redeem successor table is a type.** `RedeemSuccessorTable` names, for
  each progress and each of its own outcomes, the step that follows: for
  example, open with `opened` → perform `redeem`, and redeem with `redeemed` →
  finish with a grant. A row that misses an outcome, or names a kind its
  progress never reports, fails to compile. `decideRedeemStep` returns the
  entry for its input (`RedeemSuccessorOf`). It dispatches through
  `REDEEM_RULES`, whose type (`RedeemRules`) is a total, exact mapped type
  over `RedeemSuccessorTable`, each rule typed by its own entry, so a missing
  or extra rule fails to compile at the rules object. Dispatch matches the
  progress exhaustively and calls that progress's row, a function typed over
  its own outcomes and answering only its row's entries; the row looks its
  rule up by the outcome's kind through one documented cast, on the outcome
  index alone (the compiler cannot correlate an outcome's kind with the one
  rule that takes it). The progress needs no cast, and the 12 match arms the
  rules replaced are gone. The custody cell used to match each successor again at run
  time with ts-pattern's `run()`, so a change to the table surfaced as a
  thrown NonExhaustiveError. It now follows a single successor with no
  match and matches two with `.exhaustive()`, so a changed entry fails to
  compile in the cell. Compile-time pins in
  `packages/host/src/domain/__tests__/decide-redeem-step.property.test.ts`
  check that no other successor compiles.
- **The commit decision takes what it reads.** `decideReauthorizationCommit`
  takes a `ReestablishedCustody`: the bound's run id and the held custody.
  Both live in the DelegatedCustodyStore port's shared module,
  `packages/host/src/domain/port/delegated-custody-store.ts`, and
  `ReestablishedCustody` is derived from CT-3's `Reestablished` (its
  `bound`'s `runId` and its `held`), so a `Reestablished` is one as it
  stands: `createReauthorizationCommit` still takes the whole
  `Reestablished` as its proof and passes it unchanged.
  The commit's tests no longer forge a `Reestablished` to reach the
  decision's refusals: the shell's rows build one through
  `parseReestablished`, and the decision's rows pass plain values.
- **CT-3 declares no pure function signatures.** The per-function `…Fn`
  types for the pure functions of `delegated-custody.ts` and
  `custody-release.ts` are deleted. Each function now declares its own
  signature. CT-3 keeps the port, operation and factory signatures of the
  shell.

## Amendment (2026-12-08): an unopenable custody record says so

A contract revision of CT-2 and CT-3 ([ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md), [#73](https://github.com/peterstorm/fugue/issues/73)). It changes behaviour.

- **`custody-unopenable` is its own reason.** The framework's custody reasons
  (`packages/framework/src/types/errors.ts`) name it, and the host's
  `ReauthorizationReason`
  (`packages/host/src/domain/capability-authority-contract.ts`), derived from
  the framework cause, follows. The open rule (`REDEEM_RULES.open.unopenable` in
  `packages/host/src/domain/delegated-custody.ts`) answers it for a record
  that is present and cannot be opened. A missing record still answers
  `custody-absent`. The run store persists the new reason, and `GET
  /runs/:runId`, the owner-team notice and the sync 401 body all carry it.
- **The warn log stays.** It names the record's kid, which the reason does
  not.
- **Re-authorization is unchanged.** `reestablishDelegation` replaces custody
  from any state without opening the old record, so a run parked
  `custody-unopenable` re-authorizes exactly as one parked `custody-absent`
  (AS-041 in `run-reauthorization.acceptance.test.ts` runs both).
- **Roll forward only.** An older host cannot read a run parked with the new
  reason: ADR-0114's rollout section says exactly what it does.
