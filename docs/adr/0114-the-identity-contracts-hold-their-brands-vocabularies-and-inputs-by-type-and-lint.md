# ADR-0114: The identity contracts hold their brands, vocabularies and inputs by type and lint, not convention

## Status
Accepted (2026-12-08). Closes issue [#73](https://github.com/peterstorm/fugue/issues/73), the deliberate contract revision of the three frozen identity contracts: CT-1 (`packages/host/src/domain/run-authority-contract.ts`), CT-2 (`packages/host/src/domain/capability-authority-contract.ts`) and CT-3 (`packages/host/src/domain/delegated-custody-contract.ts`). Amends [ADR-0094](0094-per-capability-authority-mode-no-user-exchange.md), [ADR-0095](0095-delegated-continuation-run-bound-custody.md), [ADR-0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md), [ADR-0099](0099-two-pass-run-start-admission-a-pure-static-pass-verification-only-on-demand-a-pure-completion-pass.md), [ADR-0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md) and [ADR-0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md); each carries its own dated amendment. Leaves [ADR-0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md)'s HTTP disclosure classes unchanged: the new AADSTS field is never shown to the caller.

## Context

The third whole-PR review of #72 (the agent identity redesign) deferred 15 advisories because each one touched a frozen contract file. Two more were noted during remediation. Issue #73 lists all 17. They fall into three kinds.

- **Brands declared in a contract but minted elsewhere.** The contract declared `CapabilityScope`, `CapabilityCatalog`, `AdmittedCapability`, `BoundAuthority`, `GatedCapability` and `ResourceAudience`, and the owning module was documented as their only builder. Nothing enforced it: any module could write `as GatedCapability`. The invariants those brands stand for (INV-2: a scope comes from the catalog; IN-6: an authority is bound to its own run's id) held by convention and review.
- **Vocabularies that said less than what happened.** A custody record that was present but could not be opened was reported as `custody-absent`, and only a warn log told the two apart. The AADSTS code behind a federation rejection reached the broker audit record but not the run's failure. The unwired Keycloak leg always named `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` as missing, even when only the token endpoint was.
- **Inputs wider than what was read.** Several functions took more than they used or re-checked by hand what their input type could have held. An acquisition path's audit fields carried any authority mode. The keyring's active kid was a separate field from its key. The custody cell re-matched the pure successor table at run time. The commit decision took a whole `Reestablished` it barely read. The gate took the Dynamics org host as a string and parsed it again.

## Options Considered

1. **Leave the contracts frozen and document the conventions.** No churn. The invariants keep holding by review alone, and the reviewers keep raising the same advisories.
2. **Move each brand's declaration into its owning module.** The type alone would then refuse a foreign mint. But the contracts are the documented home of every shared type, consumers import from them, and moving the declarations would split each contract across a dozen modules.
3. **Keep the declarations in the contracts; give each brand one exported builder; refuse every other cast by lint; and state each closed vocabulary and narrow input in the types.**

## Decision

Option 3. The work landed in [PR #99](https://github.com/peterstorm/fugue/pull/99), in three groups: A (CT-1's brands and binders, the custody keyring and the Keycloak leg), C (CT-3's custody successor table and the inputs of its pure decisions) and B (CT-2's brands, the re-authorization and federation vocabularies, and this ADR).

### The 17 items

| # | Advisory (issue #73) | Group | What changed | Recorded in |
|---|---|---|---|---|
| 1 | `CapabilityScope` and `CapabilityCatalog` minted outside their declaring contract (s01 architecture-tech-lead-2) | A | `capability-catalog.ts` mints each through one module-private cast (`scopeOf`, `catalogOf`); lint refuses the cast elsewhere | ADR-0094 amendment (Consequences) |
| 2 | `AdmittedCapability` minted by cast in two places (s18 type-design-analyzer-2) | A | One exported builder, `admittedCapabilityFrom(CapabilityName, resource)`, used by admission and the run store's parse | ADR-0094 amendment |
| 3 | boundAuthorityOf binds any `{runId, authority}` (s18 type-design-analyzer-4) | A | One binder per source, each taking its source's proof: `boundFromAdmission`, `boundFromEstablishment`, `boundFromRenewal`, `boundFromRecord`. Neither window binder takes a `DelegationWindow`: `boundFromEstablishment` opens the window from establishment's instant, the run's span and the custody cap, and `boundFromRenewal` renews the bound's own. `boundFromRecord` takes a `RecordedRun`, a brand minted only in `packages/host/src/hitl/adapters/run-store.ts`: a run record as a run store parsed it, on both stores RunMetaSchema's parse of the store's own encoding of the record. What the brand proves is stated once, in its type doc ([run-authority-contract.ts](../../packages/host/src/domain/run-authority-contract.ts)). hitl's `RunRecord` and `RunMetadata` carry that brand; what a store is handed to write (`RunRecordFields`, `RunMetadataFields`, `QueuedRunRecord` at create) is unbranded. Remaining limit: spreading a branded value keeps the brand, so `{ ...record, authority }` still type-checks as a record; review holds that | ADR-0097 amendment, ADR-0102 amendment |
| 4 | `GatedCapability` and `ResourceAudience` minted by `as` in the gate (s18 architecture-tech-lead-4) | B | `audienceOfResource` returns `ResourceAudience` and holds its one cast; the module-private `gatedOf`, which `gateAdmitted` calls, holds the `GatedCapability` cast and derives the audience from the admitted capability's own resource, so no caller supplies one, and `GatedCapability<R>` pairs a capability of resource `R` only with a `ResourceAudience<R>` (third review round); the contract-brand-single-minter-capability-gate rule refuses both casts elsewhere. (The same advisory's `BoundAuthority` half is item 3.) | This ADR |
| 5 | ADR-0095 documents an unopenable record persisting as `custody-absent` (s01 silent-failure-hunter-2) | B | `custody-unopenable` is a re-authorization reason | ADR-0095 amendment, ADR-0101 amendment |
| 6 | afterOpen (the open rule) answers `custody-absent` for a present record (s19 silent-failure-hunter-1) | B | `REDEEM_RULES.open.unopenable` answers `custody-unopenable`; the warn log stays, for the kid | ADR-0095 amendment |
| 7 | `AcquisitionPath<M>.acquire` takes audit fields with a free authority (s14 type-design-analyzer-1) | B | `FederationAuditFields<M>`; `acquire` takes `FederationAuditFields<M>`; `federationFields` is typed by the path's mode | This ADR |
| 8 | The cipher re-checks the keyring's active kid and throws (s14 type-design-analyzer-3) | A | The keyring is `{active: {kid, key}, retired}`. `retired` holds every other kid and never the active one, so the active key is held once. `keyOf` (`custody-keyring.ts`) is the one lookup of a kid's key, and the cipher opens through it; the cipher seals under `active.key`, and its re-check and throw are gone | `packages/host/docs/data-handling.md` (Keyring) |
| 9 | The active kid and the keys are separate fields (s19 type-design-analyzer-3) | A | As 8; the contract-brand-single-minter-custody-keyring rule refuses the cast outside `custody-keyring.ts` | `packages/host/docs/data-handling.md` |
| 10 | `KeycloakLeg`'s unwired variant can name only the credentials key (s18 type-design-analyzer-3) | A | Unwired names a non-empty list of exactly the absent keys: `KEYCLOAK_AGENT_CLIENT_CREDENTIALS`, `KEYCLOAK_TOKEN_URL` or both | `packages/host/docs/auth.md` (Gating) |
| 11 | `planKeycloakLeg` blames the credentials on an unbrokered host (s18 architecture-tech-lead-2) | A | As 10: credentials with no endpoint name `KEYCLOAK_TOKEN_URL` alone, in `MintLegs.missing`, the boot warning and the unwired mint path | `packages/host/docs/auth.md` |
| 12 | `bindAdmission` recovers `AdmittedRun<PendingPlan>` by assertion (s20 type-design-analyzer-2) | A | `AdmittedRun` (and `BoundAuthority`) are distributive, so a ts-pattern match narrows the branded value with no cast; the contract-brand-single-minter-admitted-run rule | ADR-0099 amendment |
| 13 | Tests forge a whole `Reestablished` (s12 architecture-tech-lead-3) | C | `decideReauthorizationCommit` takes a `ReestablishedCustody`; tests build one through `parseReestablished` or pass plain values | ADR-0095 amendment (2026-12-08, successor table) |
| 14 | The custody cell re-matches the successor table at run time (s15 architecture-tech-lead-2) | C | `RedeemSuccessorTable` is a type and `decideRedeemStep` returns exactly its entry. It dispatches through `REDEEM_RULES`, whose type (`RedeemRules`) is a total, exact mapped type over the table, so a missing or extra rule fails to compile at the rules object. Dispatch is an exhaustive match on the progress, calling that progress's typed row, which looks its rule up by the outcome through one documented cast on the outcome index alone; the 12 match arms are gone. The cell matches by type | ADR-0095 amendment (successor table) |
| 15 | CT-3 declares a `…Fn` type per pure function (s19 architecture-tech-lead-2) | C | Deleted; each function declares its own signature, and CT-3 keeps the shell's port, operation and factory signatures | ADR-0095 amendment (successor table) |
| 16 | The node's framework error cannot carry the AADSTS code | B | The framework's `federation-rejected` cause is a `FederationRejectedCause`: with Entra's `aadsts` code, or with no `aadsts` key at all, built only by `federationRejectedCause`. The HTTP answer drops the code through the caller-safe view (see "Second review round") | ADR-0101 amendment |
| 17 | CT-2 and CT-3 type `dynamicsOrgHost` as `string` | B | Both contracts, the gate, `wouldBeGated`, `MintFacts`, the Dynamics handle builder and the wiring take `DynamicsOrgHost`; dynamicsOrgHostOf is deleted | This ADR |

### What moved from convention into type or lint

**Into lint.** One rule per owner module refuses a cast to its brands outside that module and the tests (`.claude/linter/rules/`):

| Rule | Brands | Owner |
|---|---|---|
| contract-brand-single-minter-catalog | `CapabilityScope`, `CapabilityCatalog`, `AdmittedCapability`, `DelegatedPermissions`, `BrokeredNamespaces` | `capability-catalog.ts` |
| contract-brand-single-minter-bound-authority | `BoundAuthority` | `bound-authority.ts` |
| contract-brand-single-minter-admitted-run | `AdmittedRun` | `run-authority-admission.ts` |
| contract-brand-single-minter-custody-keyring | `CustodyKeyring` | `custody-keyring.ts` |
| contract-brand-single-minter-capability-gate | `ResourceAudience`, `GatedCapability` | `capability-gate.ts` |
| contract-brand-single-minter-recorded-run | `RecordedRun`, `RunRecord`, `RunMetadata` | `packages/host/src/hitl/adapters/run-store.ts` |
| contract-brand-single-minter-dynamics-org-host | `DynamicsOrgHost` | `packages/host/src/domain/dynamics-org-host.ts` |
| contract-brand-single-minter-aadsts-code | `AadstsCode` | `packages/framework/src/types/aadsts-code.ts` |
| contract-brand-single-minter-authority-cause | `FederationRejectedCause`, `CallerSafeAuthorityUnavailable`, `CallerSafeAuthorityUnavailableCause` | `packages/framework/src/types/errors.ts` |

Every rule refuses each cast form for each of its brands `X`:

- `as X`, which also catches `as unknown as X`;
- the angle-bracket `<X>x`;
- `as Brand<…, "X">` and `<Brand<…, "X">>x`, for a brand built on the host contract's `Brand`. The framework's brands (`AadstsCode` and the three authority-cause brands) have no such form: each is a module-private unique symbol.

The family is table-tested by `scripts/__tests__/contract-brand-rules.test.ts` through the linter's public entry, `lint-project.ts --json` (what `bun run lint` runs), over a throwaway project holding the rule files verbatim; each rule's owner and brands are read from its rule file. Every form is refused in a non-owner production file and allowed in the owner and the tests, and a look-alike name, a type annotation, a generic argument and the brand's own declaration are not refused. Limit: the linter reads one line at a time, so a cast split across lines is caught only by review.

The brands stay declared in the contracts, so a type alone still cannot refuse a cast; the lint rule does, and the project lint runs in `bun run verify`.

**Into types.**

- `BoundAuthority` and `AdmittedRun` are distributive over their authority and plan, so narrowing needs no assertion (items 3, 12). CT-1 exports the unbranded shapes beside them: `DecidedPlan` (a plan that is not pending), `AdmittedRunFields` (what `AdmittedRun` brands) and `RecordedRunFields` (what `RecordedRun` brands).
- The keyring's active key is `{kid, key}`, so a keyring whose active kid has no key does not compile, and every other kid is `retired`, so the active key is held once and `keyOf` is the one lookup across both (items 8, 9).
- `KeycloakLeg` unwired holds a non-empty list of its own two keys (items 10, 11).
- `FederationAuditFields<M>` ties an acquisition's audit record to its path's mode (item 7). An `Admitted` requirement reaches its path only through `onPath`, whose callback is generic in the mode, so the path and the audit fields `federationFields` builds from it share one `M`. `mintRequirement` therefore has one `admitted` arm for both modes, with no cast, and a delegated path still cannot record `app`: forcing `federationFields` to answer `"app"`, or handing `acquireHandle` fields of the other mode, does not compile. A compile-time pin in `packages/host/src/adapters/__tests__/capability-authority.test.ts` (`Accepts<F, A>`) refuses a delegated path called with app fields, an app path called with delegated fields, and an app path called with fields of either mode.
- `RedeemSuccessorTable` is a type that `decideRedeemStep` returns entries of, and the rules it dispatches through (`REDEEM_RULES`) are typed total and exact over it (item 14).
- `dynamicsOrgHost` is a `DynamicsOrgHost`, parsed once at boot (`parseHostConfig`), so the gate no longer parses it again (item 17). A blank or raw host does not compile at the gate or the Dynamics handle builder (pinned with `@ts-expect-error` in `capability-gate.test.ts` and `graph-capability.test.ts`).
- `ReauthorizationReason` and the framework's custody reasons name `custody-unopenable` (items 5, 6). The host's `ReauthorizationReason` is derived from the framework cause, so the two cannot drift (second review round). `AadstsCode` is the framework's brand with one builder, `parseAadstsCode` (item 16).
- The federation-rejected cause and the caller-safe view are each a brand with one builder (second review round, below).

### Behaviour changes

Most of the revision changes no behaviour. Three things do.

**The unwired Keycloak leg names exactly what is missing (group A).** Credentials set with no token endpoint (an unbrokered host with no `REALM_JWT_ISSUER` and no `KEYCLOAK_TOKEN_URL`) name `KEYCLOAK_TOKEN_URL` alone. That shows in the boot warning and in the `authority-unconfigured{missing}` cause the unwired mint path answers. Before, they named `KEYCLOAK_AGENT_CLIENT_CREDENTIALS`.

**`custody-unopenable` (items 5, 6).** A custody record that is present but cannot be opened answers `reauthorization-required{custody-unopenable}`. That covers a kid the keyring no longer holds, bytes that fail authentication, and a record sealed under another binding. A missing record still answers `custody-absent`. The reason reaches every surface the old one did:

- a sync run's 401 body: `details.cause.reason`;
- a parked HITL run's `awaiting-reauthorization{reason}`, persisted by the run store and shown in `GET /runs/:runId`'s `reauthorization` block;
- the owner-team notice;
- a parked run settled `failed` at its deadline.

The `custody-unopenable` warn log is kept: it names the record's kid, which the reason does not, so the operator can tell a retired key from tampering. Re-authorization treats the new reason exactly as `custody-absent`, because re-establishment replaces custody without opening the old record. `@fuguejs/delegation-client` reads the reason as a string and needs no change. `examples/delegated-frontend` shows it as it is.

**The AADSTS code in the federation-rejected cause (item 16).** `AadstsCode` moves into the framework (`packages/framework/src/types/aadsts-code.ts`), next to the claims challenge that ADR-0111 put there. It is a positive safe integer built only by `parseAadstsCode`. The host's token-endpoint classifier now reads codes through that parser. The framework cause `federation-rejected` may carry Entra's code (`FederationRejectedCause`, built by `federationRejectedCause(reason, aadsts?)`): its persisted schema parses the code again, refuses a fractional, non-positive, unsafe or textual one, and rebuilds the cause through the builder; `formatFrameworkError` names it (`… rejected the federation (audience, AADSTS700212)`). `frameworkErrorOf` builds the cause from the fault's code, so a failed run's persisted error tells the operator which federation check Entra failed.

**ADR-0112 decision: the caller never reads the code.** A federation rejection is the operator's configuration to fix (502); the caller can act on no Entra code. Under ADR-0112, a class tells its caller only what it can act on. The operator already reads the code in the broker audit record (`aadsts`) and now in the persisted failure. So the one disclosure authority, `discloseFrameworkError` (`packages/host/src/domain/framework-error-http.ts`), answers the cause without its code: both the `details.cause` and the formatted line omit it, and a fan whose primary child was so rejected answers the same.

The caller-safe shape is a type, derived by omission and branded as a proof. The framework's `CallerSafeAuthorityUnavailable` is `AuthorityUnavailableError` with `aadsts` omitted from the federation-rejected cause, and `callerSafeAuthorityUnavailable` is its one builder. It omits through `omitAadsts` in `aadsts-code.ts`, which drops the one key and keeps every other field. A field added to a cause later therefore reaches the caller unless it is omitted there too: a decision made in one place, never a silent drop by a field-by-field rebuild. The host's `FrameworkErrorDetails` is typed over the caller-safe shape, so a body carrying a full error's cause does not compile (second review round, below).

### Second review round (CT-2, 2026-12-08)

The review of this revision raised three more points on CT-2 and the framework cause it reads. Each is settled in the type.

**1. The caller-safe view is a proof.** Derived by omission alone, the caller-safe cause was only a shape: a full error's cause, code and all, was assignable to it (an object with an extra key fits an `Omit`), so nothing stopped a host from writing `e.cause` into a caller's details. The caller-safe cause is now branded: `errors.ts` has one definition (the module-private `CallerSafe<C>`, the cause without `aadsts`, with a unique-symbol brand), and both `CallerSafeAuthorityUnavailableCause` and each variant's cause in `CallerSafeAuthorityUnavailable` are that one definition. Only `callerSafeAuthorityUnavailable` mints it, through one cast over exactly the omission. `FrameworkErrorDetails` takes its cause from the caller-safe view, so it requires the brand: `{ scope, agentClientId, cause: e.cause }` does not compile. A caller-safe failure is still an `AuthorityUnavailableError` (it has fewer keys, never other ones), so a host formats it as before. The contract-brand-single-minter-authority-cause rule refuses a cast to either caller-safe brand outside `errors.ts`.

**2. No own `aadsts: undefined`.** `isFrameworkError` compares a value's own data with its canonical parse exactly, so a federation rejection holding an own `aadsts: undefined` is not a `FrameworkError` as it stands, though it type-checked. Spelling the cause as two variants (with a code, or with no `aadsts` key) does not refuse that literal: without `exactOptionalPropertyTypes`, the variant that lacks the key still admits `aadsts: undefined`, and turning that flag on repo-wide breaks 98 framework sites alone. So the two-variant cause is branded too: `FederationRejectedCause`, minted only by `federationRejectedCause(reason, aadsts?)`, which writes the key exactly when there is a code. Any federation-rejected literal, the illegal one included, does not compile (`@ts-expect-error` pins). The persisted schema rebuilds the cause through the builder, so a record with no code recovers with no key, and `asFrameworkError` drops an own `undefined` where `isFrameworkError` refuses it. The formatter reads the code by key (`"aadsts" in c`). The spread helper that wrote the key only when there was a code (aadstsField), which a caller had to remember to use, is deleted; the host's projection (`frameworkErrorOf`) calls the builder. The same contract-brand-single-minter-authority-cause rule refuses `as FederationRejectedCause` outside `errors.ts`.

**3. The host's `ReauthorizationReason` is derived.** CT-2 declared the four re-authorization reasons a second time beside the framework cause. It is now `Extract<AuthorityUnavailableCause, { kind: "reauthorization-required" }>["reason"]`, so a reason added to the framework cause reaches the host's type, and every host match over it, with no second edit. Among the living reference docs, the full list is written in two places only: CT-2's doc on `ReauthorizationReason` and CONTEXT.md's Re-authorization entry; every other doc names the type and its own aspect.

### Third review round (2026-12-08)

The third review of PR #99 moved more of what still held by convention into types, inputs and one statement each.

**CT-1, the keyring and CT-3 (group A).**

- **Both run stores parse.** The in-memory run store, like the Redis one, mints `RecordedRun` only from RunMetaSchema's parse of its own encoding of the record, so the brand means one thing on every store; its type doc states what it proves.
- **The window binders take raw window inputs.** `boundFromEstablishment` takes establishment's instant, the run's span and the custody cap and opens the window itself; `boundFromRenewal(bound, nowMs, max)` renews the bound's own window. No caller hands either a `DelegationWindow`.
- **`decideRedeemStep` matches on the progress** and calls that progress's typed row; the one documented cast is on the outcome index alone (item 14).
- **The shared redeem answers are frozen.** The one granted step (GRANTED) and the empty log (NO_LOG) are frozen, so no caller can edit the answer every other redeem shares.
- **The cipher imports each kid's key lazily**, once per kid on first use, shared by every later seal or open under it; a failed import is not kept.
- **The lint family is tested through the linter's public entry**, its owners and brands read from the rule files (above); `scripts/` no longer imports the Loom engine.

**CT-2 and the framework cause (group B).**

1. **A gated capability derives its own audience.** `GatedCapability<R>` and `ResourceAudience<R>` are generic over the resource; the audience carries its resource as a phantom key. The one builder, the module-private `gatedOf`, takes the admitted capability alone and derives the audience through `audienceOfResource`, so no caller passes one. A spread replacing a `graph` capability's audience with a `dynamics` audience does not compile (item 4).
2. **The caller-safe view omits the code from every cause.** `callerSafeAuthorityUnavailable` applies `omitAadsts` to the cause whatever its kind, with no kind test, so a code smuggled onto a cause that never carries one still never reaches a caller.
3. **One runtime list of the re-authorization reasons.** The framework exports `REAUTHORIZATION_REASONS` beside `CUSTODY_REAUTHORIZATION_REASONS`, checked complete against the cause at compile time. The tests that wrote the reasons out by hand now read it, or a mapped record over `ReauthorizationReason`.

### Rollout: roll forward, not back

A new host reads every record an old host wrote: both changes add to a closed set or an optional field. Rolling back is not safe while any run is parked `custody-unopenable`.

What an old host does with what a new host wrote:

- **A run parked `awaiting-reauthorization{custody-unopenable}`.** The old run store's `RunStatusSchema` refuses the unknown reason, so the run's metadata is corrupt to it. `getMetadata` logs `hitl: corrupt run metadata in store (invalid shape)` once per read and answers `internal-invariant-violated` (`corrupt run metadata for '<runId>'`). `GET /runs/:runId` answers a redacted 500, and the run cannot be re-authorized, approved or settled. The active-run index keeps counting it, conservatively, against `maxQueuedRuns`. Reconciliation lists it and reports it. The run and its custody leave Redis only when their TTLs expire.
- **A run settled `failed` with that cause.** The same: the old framework's `PersistedFrameworkErrorSchema` refuses `reauthorization-required{custody-unopenable}`, so the stored failure is corrupt to it.
- **A failure carrying `aadsts`.** The old schema strips unknown cause keys, so the run reads as before, without the code.
- **A third-party consumer that matches the reauthorization reason exhaustively** fails to compile against the new framework until it handles `custody-unopenable` (framework CHANGELOG, Unreleased, Breaking).

Before rolling back, drain or re-authorize every run parked `custody-unopenable`. Or accept that those runs stay unreadable until their TTL expires.

## Consequences

**Positive:**
- Every brand in the three contracts has one builder, and the project lint refuses any other cast; reviewers no longer have to hold INV-2 and IN-6.
- An operator can tell a missing custody record from one the keyring cannot open, at the surface the caller already reads, not only in a log.
- A run's persisted failure names the AADSTS code behind a federation rejection, while the caller still reads only the closed reason.
- Several runtime re-checks became compile errors: the cipher's keyring check, the custody cell's successor re-match and the gate's host re-parse.

**Negative:**
- `custody-unopenable` breaks a consumer's exhaustive match on the reason, and a host cannot be rolled back while a run is parked with it.
- The lint rules match a cast's text on one line (`as X`, `<X>x`, the `Brand<…, "X">` literal); a cast split across lines, or written another way (a generic helper, `satisfies` with a widening), is caught only by review. Spreading a branded record keeps its brand. The brands stay declared in the contracts, so the type system alone does not stop a mint.
- The framework now owns an Entra-specific value object (`AadstsCode`), as it already owns the claims challenge.
- A consumer that wrote a `federation-rejected` cause as a literal, or built a caller's view by hand, no longer compiles: it calls `federationRejectedCause` or `callerSafeAuthorityUnavailable` (framework CHANGELOG, Unreleased, Breaking).

## Verification

- **Item 4.** `packages/host/src/domain/__tests__/capability-gate.test.ts` pins that a string is not a `ResourceAudience` and an object literal is not a `GatedCapability`. The lint rule fired on a deliberate violation: two forged casts in `capability-authority.ts` were reported at their lines, and lint exited 1. With the violation removed, lint was clean.
- **Items 5, 6.** Red first, then green:
  - The domain rule: `decide-redeem-step.property.test.ts` (unopenable → `custody-unopenable`, logged with the run id and kid).
  - The persisted round trip: `packages/framework/src/__tests__/authority-unavailable-error.test.ts`.
  - The run-store parse: `redis-stores.test.ts` and `run-status.property.test.ts`.
  - The HTTP and awaiting bodies: `framework-error-http.test.ts` (401), the CT-2 and CT-3 acceptance rows with a retired kid (`capability-authority.acceptance.test.ts`, `delegated-continuation.acceptance.test.ts`), `run-reauthorization.acceptance.test.ts`, and the client's golden body (`delegation-client-wire.contract.test.ts`, `packages/delegation-client/src/__tests__/host-wire.test.ts`).
  - Re-authorization: AS-041 in `run-reauthorization.acceptance.test.ts` runs with the same assertions for `custody-unopenable` as for `custody-absent`.
- **Item 7.** The `Accepts<F, A>` pin in `capability-authority.test.ts`, a never-called `auditModePins` whose values are kept by `void` (as `gateBrandPins` in `capability-gate.test.ts`), so the compiler is the only assertion. Loosening `acquire` back to `FederationAuditFields` breaks the build in three places. With the single `admitted` arm, forcing `federationFields` to answer `"app"` fails to compile (`"app"` is not assignable to `M`), and so does handing `acquireHandle` fields marked `delegated`.
- **The caller-safe view.** `authority-unavailable-error.test.ts` checks, over every generated `authority-unavailable` error, that `callerSafeAuthorityUnavailable` drops exactly a federation rejection's `aadsts` and keeps every other field, idempotently, and that `omitAadsts` keeps a field it does not name; a compile-time pin checks the caller-safe federation cause has no `aadsts` key. Red first: the tests failed on the missing exports.
- **Second review round, item 1.** `authority-unavailable-error.test.ts`'s `causePins` refuse, with `@ts-expect-error`, a full error's cause and a full error as caller-safe, and a literal of a cause that never carries a code; and accept the builder's answer as an `AuthorityUnavailableError`. `framework-error-http-wrapped.test.ts`'s `detailsPins` refuse `FrameworkErrorDetails` built over a full error's `e.cause`. Mutation: with the caller-safe brand removed, all four of those pins go unused (TS2578), in the framework and the host.
- **Second review round, item 2.** Red first: a federation rejection with an own `aadsts: undefined` was a `FrameworkError` (`isFrameworkError` answered true); now it is not, and `asFrameworkError` recovers it with no `aadsts` key (`authority-unavailable-error.test.ts`). A property checks that `federationRejectedCause` writes the key exactly when there is a code and that every cause it builds is canonical and round-trips; `acquisition-fault.property.test.ts` checks that a host fault holding an own `undefined` still projects a canonical cause. The `@ts-expect-error` pins refuse the `aadsts: undefined` literal and a literal with a code. Mutation: with the cause's brand removed, both pins go unused (TS2578): the two-variant union alone admits the illegal literal.
- **Second review round, item 3.** Adding a reason to the framework cause, with the host unchanged, failed the host typecheck at two exhaustive matches over `ReauthorizationReason`.
- **The authority-cause lint rule.** `scripts/__tests__/contract-brand-rules.test.ts` reads it from its rule file (owner `errors.ts`, three brands, no Brand literal form): every cast form refused outside the owner, none in the owner or the tests, no look-alike refused.
- **No HTTP body shows the code.** `run-failure-disclosure.acceptance.test.ts` runs a node failing `federation-rejected` with AADSTS 700212 through the real host path. Sync: the 502 body names the reason alone. Durable, after an approved gate: the stored run record holds `"aadsts":700212`, so the check is not vacuous, and neither `GET /runs/:runId` of the failed run nor a later approve's 409 carries the digits. These are every route that renders a persisted failure: the run view is the only one (`runs.ts`, `failedRunError`), the run start answers its in-hand failure through the same disclosure, and the approve and re-authorization refusals name the run's status only. Bypassing the caller-safe view in `framework-error-http.ts` fails both tests.
- **Item 16.** Red first, then green:
  - The mapping: `acquisition-fault.property.test.ts`.
  - The round trip and the schema refusals: `authority-unavailable-error.test.ts`.
  - The caller's 502 body naming the reason alone: `framework-error-http.test.ts`.
  - AS-005 in `capability-authority.acceptance.test.ts` expects the code on the cause.
- **Item 17.** `dynamics-org-host.test.ts` checks that a parsed host's audience is exactly `https://<host>`. The `@ts-expect-error` pins above refuse a raw host.
- **Third review round, item 1.** Red first: in `capability-gate.test.ts`'s `gateBrandPins`, a gated capability spread with another resource's audience compiled (TS2578, the `@ts-expect-error` unused); now it is refused. Mutation: with the audience's phantom resource key removed, the pin goes unused again.
- **Third review round, item 2.** Red first: a property in `authority-unavailable-error.test.ts` found an `authority-unconfigured` cause carrying a smuggled `aadsts` that the caller-safe view kept; now no cause of any kind comes out with an `aadsts` key.
- **Third review round, item 3.** Mutation: adding a reason to the framework cause without listing it fails the framework typecheck at the completeness check beside `REAUTHORIZATION_REASONS`.
- Groups A and C list their own verification in their commits and amendments.
