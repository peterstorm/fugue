# ADR-0097: Run-bound authority replaces the process-global subject-token side channel

## Status
Accepted (2026-12-02). Partially supersedes [ADR-0053](0053-per-invocation-capability-axis.md) and [ADR-0054](0054-capability-broker-port-passthrough.md): the host broker they describe is replaced by the run-bound broker below. Amended by [ADR-0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, #73): one binder per source, `BoundAuthority` distributive, held by lint.

## Context

The capability broker is built once at boot, but each run needs credentials
under its own authority. Since the 2026-06-12 amendment of
[ADR-0058](0058-two-path-inbound-host-auth.md), a user run reached the broker
through a side channel: the run-context factory bound the verified inbound
bearer into a process-global SubjectTokenRegistry (`runId → SubjectToken`),
the broker resolved it per node to present as the RFC 8693 `subject_token`, and
teardown released it. The broker also re-derived the agent client from
`inv.origin` on every invocation (agentClientIdFromFrameworkOrigin).

That shape fails the redesign's requirements:

- **Shared mutable state with bind and release discipline.** A missed release
  leaks a user token past its run, and a wrong key serves one run's token to
  another. The subject-token teardown tests existed only to police this.
- **Nothing survives suspension.** The map is process-local and never
  persisted, so a HITL user run that resumes after a suspension, or outlives the
  inbound token, has no authority to act under (FR-016, FR-020).
- **The user token is held when it need not be.** Every user run bound its
  token, even when all its capabilities run as the agent (FR-004), and the only
  consumer was a user token exchange that FR-003 forbids for every origin and
  mode ([ADR-0094](0094-per-capability-authority-mode-no-user-exchange.md)).

The replacement must keep the framework vendor-neutral
([ADR-0054](0054-capability-broker-port-passthrough.md)) and must decide a run's
authority before the HITL fork or a concurrency slot (AS-010).

## Options Considered

1. **Run-bound authority (chosen).** A pure planner decides an immutable
   `RunAuthority` value at admission. A boot-scoped `CapabilityAuthority` builds
   each run's broker as a closure over that value. The HITL run record persists
   it.
   - Pros: no process-global registry; an authority is a value, so it cannot
     leak across runs and needs no teardown; it persists with the HITL record
     and is rebound on resume; delegated caches die with the run; refusals are
     typed and decided before concurrency; the framework stays vendor-neutral.
   - Cons: the run-start path (route, host composition, node-context factory,
     HITL service and executor) changes signature, a broad surface.

2. **Boot-scoped broker plus a process-global RunAuthorityRegistry.** Keep one
   broker; store each run's authority (and a delegated run's user token) in a
   map keyed by `runId`, resolved at mint time; delegate lazily on first use,
   eagerly only for HITL runs.
   - Pros: fewer signature changes; resembles the existing registry.
   - Cons: the same shared mutable state and release discipline as the
     subject-token registry; lazy delegation keeps the raw user token past
     admission; two delegation timings are two code paths to prove.

3. **Framework-native authority mode.** `requires` entries and
   `InvocationOrigin` carry the mode, and a framework run-start preflight
   validates delegation.
   - Pros: one place for the mode; reusable by other hosts.
   - Cons: puts Entra and delegation concepts into the framework (ADR-0054);
     the framework preflight runs after the host takes a concurrency slot, so
     it cannot refuse before acquisition (AS-010); it would still need host-only
     facts (the token binding, the custody store).

4. **Keep exchangeV2 and the registry "for later", unwired.**
   - Pros: no deletion churn.
   - Cons: FR-003 forbids user exchange outright, and dead credential plumbing
     is exactly what CONTEXT.md Key Invariant 8 (no shims) rules out.

## Decision

**A run's authority is an immutable value bound to the run, and its broker is a
closure over it, built once per execution bracket by the run-authority
lifecycle.**

- **The value.** `RunAuthority` (`packages/host/src/domain/run-authority-contract.ts`)
  is `unbrokered | agent | user-app | user-delegated`, each brokered variant
  carrying the agent client, the initiator where there is one, and its admitted
  `access`. No variant holds a run id or an audience. The branded
  `BoundAuthority` pairs it with the run id, built only by the four binders in
  `packages/host/src/domain/bound-authority.ts`: `boundFromAdmission`,
  `boundFromEstablishment`, `boundFromRenewal` and `boundFromRecord`, the
  record binder taking the `RecordedRun` brand that only the run record codec
  mints (amended below).
- **Sources.** The sync route takes it from admission; a HITL slice takes it
  from `RunRecord.authority` (`packages/host/src/hitl/types.ts`) through
  `boundFromRecord(record)`.
  - *Amended 2026-12-08 (#73):* these bullets first named one binder,
    boundAuthorityOf, which took any `{ runId, authority }`.
    `packages/host/src/domain/bound-authority.ts` now has one binder per
    source, each taking that source's own proof of the pairing:
    `boundFromAdmission` (a decided `AdmittedRun`), `boundFromEstablishment`
    (a pending `AdmittedRun`, establishment's clock read, the run's span and
    the leg's custody cap; it opens the window itself), `boundFromRenewal`
    (the bound it renews, and renews its own window at the renewal instant)
    and `boundFromRecord` (a `RecordedRun`: a run record as a run store
    parsed it). `RecordedRun` is a brand minted only by `parseRecordedMeta`
    in `packages/host/src/hitl/adapters/run-record-codec.ts`, the pure run
    record codec both run stores import. It is the run metadata schema's
    parse of the store's own encoding of a record, which every record on
    either run store, Redis or in-memory, comes from; the codec reads the
    record's authority through `parseRunAuthority`
    (`packages/host/src/domain/run-authority-wire.ts`). What the brand proves is
    stated once, in its type doc
    ([run-authority-contract.ts](../../packages/host/src/domain/run-authority-contract.ts)).
    `RunRecord` and `RunMetadata` carry it, and what a caller
    hands a store to write is the unbranded `RunRecordFields`. Neither a loose
    pair nor a structural literal of every record field compiles as a record.
    `BoundAuthority` is distributive over its authority, so a holder narrows it
    with a ts-pattern match on `authority.kind` and keeps the very pair;
    nothing re-pairs a run id. Lint refuses a cast to `BoundAuthority`, and to
    `RecordedRun`, `RunRecord` or `RunMetadata`, outside each brand's owner
    and the tests; ADR-0114's
    [rule table](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md#what-moved-from-convention-into-type-or-lint)
    names the rules, and its generator table their owners. The limit
    the types cannot close: a holder of a branded record can spread it and
    replace a field, and the spread keeps the brand; the brands stop a pair
    being assembled from loose parts, not a branded one being edited on
    purpose.
- **The broker.** `createCapabilityAuthority`
  (`packages/host/src/adapters/capability-authority.ts`) is boot-scoped and
  exposes only `forRun(bound: BoundAuthority<BrokeredRunAuthority>)`, which
  returns `{ broker, origin }`: the broker closes over `bound`, and the origin
  is `originOf(bound.authority)` (`packages/host/src/domain/run-authority-views.ts`),
  the only `RunAuthority → InvocationOrigin` derivation. No origin is stored
  beside an authority, so the two cannot disagree. The broker never reads
  `inv.origin`.
- **Routing.** Per requirement, the pure `routeRequirement` (over the run's
  access, the boot brokered namespaces and the name) chooses `app`,
  `delegated`, `pass-through` or `refused-not-admitted`. The mint path reads no mode and no catalog, and never asks whether a run is
  delegated; an `app`-access run has no delegated arm at all.
- **Custody binding.** A `user-delegated` `forRun` creates the run's one custody
  cell, whose key and AAD come from `custodyBindingOf(bound)`
  (`packages/host/src/domain/delegated-custody.ts`) — run id, agent client,
  initiator `oid`/`tid`, custody expiry — so a sealed credential opens only for
  that run ([ADR-0095](0095-delegated-continuation-run-bound-custody.md)).
- **One caller.** `createRunAuthorityLifecycle`
  (`packages/host/src/adapters/run-authority-lifecycle.ts`) alone calls
  `forRun`, once per brokered bracket — `withEstablishedAuthority` for a sync
  run, `withRecordedAuthority` for a HITL slice, after the slice's drift check —
  and never for an unbrokered run. Its `AuthorizedRun` has a module-private
  constructor; `mintingAuthorityOf` is the only way a body reaches the handle
  (INV-6). The wiring does not expose the capability authority.
- **Deleted, with no shims:** SubjectTokenRegistry
  (adapters/subject-token-registry.ts), SubjectToken, markSubjectToken,
  subjectTokenForIdentity, the bindSubjectToken option,
  withSubjectTokenRelease, inertResolveSubjectToken,
  agentClientIdFromFrameworkOrigin, exchangeV2, buildExchangeV2Body and
  TOKEN_EXCHANGE_GRANT_TYPE. The lint rule
  `.claude/linter/rules/inv-1-no-rfc8693-token-exchange.json` keeps the
  token-exchange grant out of production source (INV-1).

## Consequences

**Positive:**
- No code path reaches a user bearer on an `app` run: the inbound token is used
  only to verify and establish delegation, never registered (FR-003, FR-004).
- An authority cannot leak across runs or outlive one; there is nothing to bind
  or release, and delegated access cells die with the `forRun` closure.
- HITL user runs resume after suspension and beyond the inbound token's
  lifetime, with initiator attribution on the persisted record (FR-016,
  FR-020).
- Only the lifecycle can build a handle, because `AuthorizedRun`'s constructor
  is module-private, so callers carry no bind or release discipline.
- The framework seam is unchanged: `InvocationOrigin` stays string-only.

**Negative:**
- Broad signature churn across the run-start path, the HITL service and the
  executor, landed as one cut-over.
- A persisted authority can drift from the boot catalog while a run is
  suspended; a resume slice must check it and fail closed, a cost the registry
  never paid because it persisted nothing
  ([ADR-0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md)).
- The persisted record now holds identity facts (initiator realm subject,
  `oid`, `tid`) for the life of the run, so their retention is a data-handling
  obligation (`packages/host/docs/data-handling.md`).
- INV-6 is advisory, not lint-checked. The module-private `AuthorizedRun`
  constructor stops any other module building a handle, but no lint detects a
  second `forRun` inside the lifecycle or a handle carried into another
  bracket; `packages/host/src/__tests__/minting-handle.matrix.test.ts` guards
  those cases.
