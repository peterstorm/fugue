# ADR-0105: A resume slice fails closed when the admitted authority drifted from the boot catalog

## Status
Accepted (2026-12-02). Amended by [ADR-0106](0106-a-delegated-capability-requests-exactly-the-permissions-its-catalog-entry-names.md): drift gains `permissions-changed`.

## Context

A run's authority is decided once, at run start (ADR 0099), and bound to the
run for its whole life (ADR 0097): admission resolves each brokered capability
requirement to its mode (`app` or `delegated`) and persists that resolution as
the run's `access` on the HITL run record. The mint path routes by that
admitted access only, never by the live catalog.

A HITL run can sit suspended at a gate for hours. Meanwhile the host may be
redeployed with a different capability catalog, or with brokering switched on
or off (`REALM_JWT_ISSUER` set or unset). When the run resumes, its later
nodes would run under an authority nobody admitted: a capability flipped to
`delegated` while the run holds only `app` access, a capability removed from
the catalog, a capability whose resource moved, or a namespace the run passed
through unbrokered that the new host now brokers. The last case is silent: a
pass-through requirement never reaches the broker, so nothing downstream would
notice.

A resume has no fresh user presentation, so the host cannot simply admit the
run again. The spec (FR-026, AS-042) requires the check at the start of every
resume slice, before any node runs, failing with a typed error that names the
capabilities.

## Options Considered

1. **Check the admitted access against the boot brokering state at every HITL slice start** (chosen)
   - Pros: one pure function decides it before any credential is acquired or
     node runs; covers mode, removal, resource and pass-through drift alike;
     the run fails as a whole rather than half-executing.
   - Cons: the run must persist the names it passed through, and a run that
     would have finished on unchanged capabilities still fails if any
     requirement of its DAG drifted.

2. **Check per node inside `routeRequirement` on the mint path**
   - Pros: no slice-level step; only capabilities actually used are checked.
   - Cons: a drifted run executes its first nodes before failing; a
     pass-through requirement never reaches the router, so newly brokered
     drift is invisible there; the mint path would need the catalog.

3. **Re-admit the run against the new catalog at resume**
   - Pros: the run continues under whatever the host now allows.
   - Cons: a resume carries no fresh presentation, so this widens authority
     without consent (NFR-010), which is the failure the check exists to stop.

4. **Record the boot catalog's brokered namespace set in `access`**
   - Pros: pass-through drift is detectable by namespace comparison.
   - Cons: a second copy of a catalog fact that can disagree with the catalog
     (already rejected for ADR 0094's mode table).

## Decision

**Every HITL resume slice runs `checkAdmittedAuthority` against the boot brokering state before it builds any handle or runs any node; any drift fails the run `authority-unavailable{authority-changed}`.**

- **Every run carries a checkable access.** Each `RunAuthority` variant
  carries its admitted access (`AdmittedAccess = RunAccess | UnbrokeredAccess`,
  `packages/host/src/domain/run-authority-contract.ts`). `RunAccess.passThrough`
  holds the names pass 1 classified `not-brokered`: a fact about this run, not
  a copy of a catalog fact. The `unbrokered` variant carries
  `UnbrokeredAccess{passThrough}` with every requirement name, since a host
  without a realm issuer brokers nothing. The access is built only by
  `accessOf`, `unbrokeredAccessOf` and the run-store parser `parseRunAccess`,
  which refuses a name in more than one set.
- **One pure check.** `checkAdmittedAuthority(access, now: BrokeringNow,
  requirements)` in `packages/host/src/domain/run-authority-drift.ts` classifies each
  current requirement name under the boot state (`brokered{catalog}`:
  `classifyCapability`; `unbrokered`: nothing classifies brokered) and compares
  it with its admission:
  - a name in an access map that no longer classifies `brokered`: `removed`;
  - a name in a map whose `authorityOf` mode differs: `mode-changed`;
  - a name in a map whose catalog resource differs from the persisted one:
    `resource-changed{from, to}`;
  - a name in `passThrough` that now classifies `brokered` or `unknown`:
    `newly-brokered`, so an unbrokered run resumed on a brokered host fails for
    each requirement in a brokered namespace;
  - a name in neither (the DAG gained a requirement while suspended) is left to
    `routeRequirement`, which refuses it `capability-not-admitted` at mint time.

  Changes are sorted by capability name and returned as
  `Err(AuthorityChanged)` with a non-empty list. The check reads modes only
  through `authorityOf`, so it is a sibling of the catalog's INV-2 owner.
- **One boot brokering value.** `brokeringOf` in
  `packages/host/src/domain/authority-legs.ts` builds `BrokeringNow` once at
  boot; `composeRunAuthorityWiring` (`packages/host/src/adapters/run-authority-wiring.ts`)
  hands the same value to admission and to the lifecycle.
- **Where it runs.** `withRecordedAuthority` in
  `packages/host/src/adapters/run-authority-lifecycle.ts` runs the check first,
  unbrokered runs included; an `Err` builds no handle and runs no body. The
  HITL executor (`packages/host/src/hitl/adapters/run-executor.ts`) settles the
  run `failed` with `authority-unavailable{authority-changed{changes}}`
  (`authorityChangedError`, ADR 0101), so it ends through `endRun` and custody
  is released. The HTTP mapping is 409, not a circuit failure
  (`packages/host/src/domain/framework-error-http.ts`). The persisted cause
  carries each change's capability and kind; a `resource-changed` change's
  resources stay in the domain value and the log.
- **Sync runs are not checked.** A synchronous run has one slice, admitted
  against the same boot state it runs under.

## Consequences

**Positive:**
- A resumed run can never act under an authority it was not admitted for: no
  silent mode flip, removed capability, moved resource or newly brokered
  pass-through (FR-026, NFR-010).
- The failure happens before any node, credential acquisition or realm and
  Entra egress, and names exactly the drifted capabilities.
- The decision is one pure, property-tested function with no I/O; the mint
  path stays catalog-free.

**Negative:**
- A catalog or brokering change fails every suspended HITL run that touches a
  drifted capability, even a benign change such as a resource rename. The
  operator must restart those runs; there is no migration path.
- The check covers every requirement of the DAG, not only those of nodes still
  to run, so a drift in an already-completed node's capability still fails the
  run.
- A requirement added to a DAG while a run is suspended is not reported here;
  it fails later, at its node, through `capability-not-admitted`.
- The persisted failure drops the `from` and `to` resources of a
  `resource-changed` change; they are visible only in the host log.
