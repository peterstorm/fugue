# PR #99 remediation record (#73 contract revision)

The PR's frozen diff (about 356k UTF-16 units) exceeds a reviewer's read budget, so each round reviews three partitions: `ct13` (CT-1/CT-3 code and tests, lint rules), `ct2` (CT-2, framework, acceptance) and `docs`.

## Round 1

- Review runs: `.claude/reviews/review-and-fix-runs/rf73-r1-{ct13,ct2,docs}`. Engine counts: 0 surviving critical, 0 refuted critical; 8 + 7 + 3 advisory.
- Policy publications: `rf73-r1-{ct13,ct2,docs}-policy`. 17 accepted, 1 dismissed (ct13 code-simplifier-2: the reviewer judged the duplicated keying in `decideRedeemStep` deliberate, since it keeps the exhaustive check over every pair).
- Defect family: `not-required`.

| Finding | Fix |
|---|---|
| ct13 type-design-analyzer-1, architecture-tech-lead-1 | `RecordedRun` is a brand minted only by `recordedOf` at the run store's read; `RunRecord`/`RunMetadata` carry it; `boundFromRecord` refuses a structural literal (pinned). Test producers are test-side casts. |
| ct13 pr-test-analyzer-2 | Properties: `boundFromEstablishment` yields exactly the five authority fields (no grant); `boundFromRenewal` changes only `delegation`. |
| ct13 pr-test-analyzer-1, type-design-analyzer-2; ct2 pr-test-analyzer-2, architecture-tech-lead-1 | Every single-minter rule refuses `as X`, `<X>x` and `Brand<…, "X">` forgeries; new rules for `RecordedRun`, `DynamicsOrgHost`, `AadstsCode`; `scripts/__tests__/contract-brand-rules.test.ts` table-tests every rule through the Loom linter engine. |
| ct13 code-simplifier-1, -3 | `AdmittedRunFields` and `DecidedPlan` exported once from CT-1. |
| ct2 pr-test-analyzer-1 | Acceptance: a persisted cause with AADSTS 700212 never reaches the sync 502, `GET /runs/:id` or the approve 409 (stored record proven to hold it). No leak found. |
| ct2 type-design-analyzer-1 | `CallerSafeAuthorityUnavailable` derived by `omitAadsts` in the framework; the host's hand-built copy is deleted. |
| ct2 architecture-tech-lead-2, code-simplifier-1 | One `admitted` routing arm via a mode-generic `onPath`; a delegated path still cannot record `app` (pinned). |
| ct2 code-simplifier-2 | Type pins use `void`, not runtime `toEqual`. |
| docs comment-analyzer-1 | ADR-0097 names the four binders. |
| docs architecture-tech-lead-1, -2 | Each reference doc states the current reason set once and names `ReauthorizationReason` (CT-2) as owner; dated history notes removed from living docs. CONTEXT.md and ADR-0102 describe `RecordedRun` as the store-minted brand. ADR-0114 records all of it. |

Validation: `bun run verify` 0 (host 5927 pass, framework 4631 pass, scripts 566 pass, lint clean).

## Round 2

- Review runs: `rf73-r2-{ct13,ct2,docs}`. Engine counts: 0 surviving critical; ct13 9 advisory, docs 2 advisory, all accepted (`rf73-r2-{ct13,docs}-policy`).
- `rf73-r2-ct2` ended `terminal-blocked`: its pr-test-analyzer failed read coverage on both attempts, and a standalone run cannot be restarted. The partition's five other reviewers reported five advisories; all were accepted and fixed here by hand, and round 3 re-reviews the ct2 partition in full.

| Finding | Fix |
|---|---|
| ct13 type-design-analyzer-1 | `AdmittedCapability.name` is a `CapabilityName` (red pin first). |
| ct13 type-design-analyzer-2 | `RecordedRun` documents what it proves per store: parsed bytes on Redis, held by the in-memory double. |
| ct13 type-design-analyzer-3 | `CustodyKeyring` is `{ active: { kid, key }, retired }`; `keyOf` is the one lookup; property tests. |
| ct13 architecture-tech-lead-1 | `REDEEM_RULES` is a total, exact mapped type over `RedeemSuccessorTable`; one lookup replaces 12 match arms (a removed or extra rule fails to compile, shown both ways). |
| ct13 architecture-tech-lead-2 | `RunRecordFields extends RecordedRunFields`. |
| ct13 architecture-tech-lead-3 | `brand-producer-parity.test.ts` pins each test-side brand producer to its production binder (11 tests, negative control shown). |
| ct13 code-simplifier-1..3 | `authorityOfStep`; the bound-authority header points at the type doc; one `RedeemProgressKind`. |
| ct2 (blocked run) type-design-analyzer-1 | The caller-safe cause and error are branded, minted only by `callerSafeAuthorityUnavailable`; `FrameworkErrorDetails` requires the brand; lint rule and table row. |
| ct2 (blocked run) type-design-analyzer-2 | `FederationRejectedCause` is a branded two-variant union built only by `federationRejectedCause`; an own `aadsts: undefined` is refused (red first). |
| ct2 (blocked run) architecture-tech-lead-1 | The host's `ReauthorizationReason` derives from the framework cause. |
| ct2 (blocked run) code-simplifier-1, -2 | One caller-safe definition; `expectDelegatedBound` at four sites. |
| docs comment-analyzer-1, architecture-tech-lead-1 | ADR-0097 names the recorded-run rule's brands; the full reason list lives only in CT-2 and CONTEXT.md. |

What the CT-2 changes fixed, and why (this was ADR-0114's "Second review round" section until the ADR was folded to state only the current design):

1. **The caller-safe view became a proof.** Round 1 derived the caller-safe cause by omission alone, which made it only a shape: a full error's cause, code and all, was assignable to it (an object with an extra key fits an `Omit`), so nothing stopped a host from writing `e.cause` into a caller's details. The fix gave `errors.ts` one definition (the module-private `CallerSafe<C>`, the cause without `aadsts`, with a unique-symbol brand) that both caller-safe types are; `callerSafeAuthorityUnavailable` became its only minter, `FrameworkErrorDetails` came to require the brand, and the contract-brand-single-minter-authority-cause rule was added. Evidence: with the brand removed, the four new `causePins`/`detailsPins` go unused (TS2578), in the framework and the host.
2. **No own `aadsts: undefined`.** `isFrameworkError` compares a value's own data with its canonical parse exactly, so a federation rejection holding an own `aadsts: undefined` type-checked but was not a `FrameworkError`. Spelling the cause as two variants did not refuse the literal: without `exactOptionalPropertyTypes` the variant lacking the key still admits it, and turning that flag on repo-wide broke 98 framework sites alone. So the two-variant cause was branded (`FederationRejectedCause`, minted only by `federationRejectedCause`). The spread helper that wrote the key only when there was a code (aadstsField), which every caller had to remember to use, was deleted, and the host's projection (`frameworkErrorOf`) now calls the builder. Red first: `isFrameworkError` answered true for the own-`undefined` value.
3. **The host's `ReauthorizationReason` became derived.** CT-2 had declared the four reasons a second time beside the framework cause; it became an `Extract` over the framework cause, so a reason added there reaches the host's type and every match over it with no second edit. Evidence: adding a reason to the framework cause, with the host unchanged, failed the host typecheck at two exhaustive matches.

Validation: `bun run verify` 0 (host 5941, framework 4632, lint clean).

## Round 3

- Review runs: `rf73-r3-{ct1,ct3,ct2,docs}` (repartitioned: CT-1, CT-3, CT-2, docs). 0 surviving critical in every run. Advisories, all accepted: ct1 10, ct2 5, docs 7 (`rf73-r3-{ct1,ct2,docs}-policy`).
- `rf73-r3-ct3` ended `terminal-blocked`: its pr-test-analyzer failed read coverage on both attempts. Its four finished reviewers' five advisories were accepted and fixed by hand; round 4 re-reviews the partition.

| Finding | Fix |
|---|---|
| ct1 type-design-analyzer-1, architecture-tech-lead-1 | The in-memory run store encodes every write and holds `parseStoredMeta`'s parse, as Redis does; `RecordedRun` means the same on both stores (4 red parity tests first). |
| ct1 type-design-analyzer-2 | `boundFromEstablishment` takes the clock read, span and cap and opens the window; `boundFromRenewal(bound, nowMs, max)` renews the bound's own; a `DelegationWindow` argument does not compile. |
| ct1 architecture-tech-lead-2, -3 | The rule test reads owner and brands from each rule file and lints through `lint-project.ts --json`; the scripts allow-list entry for engine internals is gone. |
| ct1 pr-test-analyzer-1, -2 | Both-keys warning text asserted; `forRun` receives the identical bound (`toBe`, red shown). |
| ct1 code-simplifier-1..3 | Shared `unwrap`; `recordedOf` points at the type doc; no magic answer count. |
| ct3 (blocked run) type-design, architecture-tech-lead | `decideRedeemStep` matches on progress and calls a typed row (one documented outcome-index cast); every pair walked at runtime; `GRANTED`/`NO_LOG` frozen; the cipher imports each kid's key once, lazily. |
| ct3 (blocked run) code-simplifier | `faulted(redemption, step)`. |
| ct2 type-design-analyzer-1 | `GatedCapability<R>` pairs a capability with its own resource's audience; private `gatedOf` derives it. |
| ct2 architecture-tech-lead-1 | `callerSafeAuthorityUnavailable` omits `aadsts` from every cause (property red first). |
| ct2 architecture-tech-lead-2, code-simplifier-1, -2 | The framework exports `REAUTHORIZATION_REASONS`, checked complete at compile time; tests read it. |
| docs comment-analyzer-1..5, architecture-tech-lead-1, -2 | CONTEXT row rewritten; reason list in one living doc; CHANGELOG fixed; ADR-0114 cites PR #99; RecordedRun owned by its type doc. |

What round 3 changed, and why (this was ADR-0114's "Third review round" section until the ADR was folded to state only the current design):

- **Both run stores parse.** After round 2, `RecordedRun` meant parsed bytes on the Redis store but a value merely held by the in-memory store, so one brand proved two different things. The in-memory store now encodes every write and holds the parse of that encoding, as Redis does.
- **The window binders take raw window inputs**, so no caller can hand either one a `DelegationWindow` opened elsewhere.
- **`decideRedeemStep` matches on the progress** and calls that progress's typed row, which moved round 2's one cast from the whole dispatch to the outcome index alone.
- **The shared redeem answers are frozen** (GRANTED, NO_LOG), since every granting redeem shares one object and any caller could have edited it.
- **The cipher imports each kid's key lazily**, once per kid on first use; a failed import is not kept, so the next use imports again.
- **The lint family is tested through the linter's public entry**, its owners and brands read from the rule files; `scripts/` no longer imports the Loom engine's internals.
- **A gated capability derives its own audience.** `GatedCapability<R>` and `ResourceAudience<R>` became generic over the resource, the audience carrying its resource as a phantom key, and the one builder (the module-private gatedOf) took the admitted capability alone. Red first: in `gateBrandPins`, a gated capability spread with another resource's audience compiled; after the fix it was refused, and removing the phantom key made the pin go unused again.
- **The caller-safe view omits the code from every cause**, with no kind test. Red first: a property found an `authority-unconfigured` cause carrying a smuggled `aadsts` that the view kept.
- **One runtime list of the re-authorization reasons.** The framework exports `REAUTHORIZATION_REASONS` beside `CUSTODY_REAUTHORIZATION_REASONS`, checked complete against the cause at compile time; the tests that wrote the reasons out by hand now read it, or a mapped record over `ReauthorizationReason`. Mutation: a reason added to the cause without listing it fails the framework typecheck at the completeness check.

Validation: `bun run verify` 0 (host 5953, framework 4633, scripts 571, lint clean).

## Round 4

- Review runs: `rf73-r4-{ct1,ct3,ct2h,ct2f,docs}` (CT-2 split into host and framework halves; every reviewer's read coverage held). 0 surviving critical in every run. 27 advisories: 26 accepted, 1 dismissed (`rf73-r4-*-policy`).
- Dismissed: ct3 architecture-tech-lead-1, deriving `RedeemSuccessorTable` from `REDEEM_RULES`. CT-3 owns the table and the rules are compile-checked against it; deriving the table from the implementation would invert that ownership.

| Finding | Fix |
|---|---|
| ct1 pr-test-analyzer-1, architecture-tech-lead-1 | The parity test admits a user-delegated run for real and is keyed by every plan and authority kind; a missing row fails the build. |
| ct1 architecture-tech-lead-2 | One `parseRecordedMeta` holds the schema parse and the `RecordedRun` brand for both stores, the readback and the intent decode. |
| ct1 architecture-tech-lead-3 | `scripts/contract-brand-families.ts` is the one table; `bun run generate:brand-rules` writes the rule files, and a test pins them byte for byte. |
| ct1 code-simplifier-1 | The bound-authority header is one pointer line. |
| ct3 pr-test-analyzer-1 | A failed key import is not cached (mutation shown). |
| ct3 type-design-analyzer-1, architecture-tech-lead-3 | `ReestablishedCustody` is derived from `Reestablished`; `decideReauthorizationCommit` moved to `domain/port/delegated-custody-store.ts`. |
| ct3 type-design-analyzer-2, architecture-tech-lead-2, code-simplifier-2 | The cipher reads key bytes only on a cache miss (red read count first). |
| ct3 code-simplifier-1, -3 | `rowOf` doc is two sentences; the every-pair walk is typed by the table, with no widening cast. |
| ct2h type-design-analyzer-1, architecture-tech-lead-1 | `gateAdmitted` matches on resource and builds each `GatedPairing<R>`, so the compiler checks the pairing (red mutation shown). |
| ct2h architecture-tech-lead-2 | The `onPath` continuation is gone; `AcquisitionPath<M>.attemptFor` stamps the audit fields with the path's own mode. |
| ct2h architecture-tech-lead-3 | One `type-pins.ts` fixture (`Accepts`, `Refuses`, `Equals`, `Pins`); a deliberate pin break fails `bun run typecheck`. The host tsconfig excludes `src/__tests__` (481 pre-existing errors), so every pin lives in a covered directory. |
| ct2h pr-test-analyzer-1 | AADSTS 700212 reaches the cause through the capability authority and is absent from the disclosed error. |
| ct2h code-simplifier-1..3, ct2f code-simplifier-1, -2 | `orgHostOf`; one cast in `audienceOfResource`; the framework exports `CUSTODY_REAUTHORIZATION_REASONS` and `FEDERATION_REJECTION_REASONS`; `PARK_REASONS` is `z.enum(REAUTHORIZATION_REASONS)`. |
| ct2f architecture-tech-lead-1 | `omitAadsts`, `WithoutAadsts` and `aadstsCodeSchema` left the framework's public index. |
| docs architecture-tech-lead-1, -2 | ADR-0114 states the current design once, with the review history here; the other amendments name their own brand and link to its rule table. |

Validation: `bun run verify` 0 (host 5961, framework 4633, scripts 571, lint clean).

## Round 5

- Review runs: `rf73-r5-{ct1,ct3,ct2h,ct2f,docs}`. 0 surviving critical in every run; every reviewer's read coverage held. 21 advisories: 20 accepted, 1 dismissed (`rf73-r5-*-policy`).
- Dismissed: ct1 architecture-tech-lead-1, unique-symbol brands per owner module. A type assertion compiles against a unique-symbol brand whenever the types overlap, so it would not retire the single-minter rules, and declaring the symbol in the owner would make each CT contract depend on its implementation.

| Finding | Fix |
|---|---|
| ct1 pr-test-analyzer-1 | The setStatus refusal parity case runs on both stores; equal Errs, record unchanged on each. |
| ct1 type-design-analyzer-1 | The unwired Keycloak leg is per-key state (`credentials`/`endpoint`, at least one absent); `keycloakMissingOf` derives the list; warning text unchanged. |
| ct1 architecture-tech-lead-2 | `hitl/adapters/run-record-codec.ts` is the pure codec and sole `RecordedRun` minter; `run-store.ts` is no longer exempt. |
| ct1 architecture-tech-lead-3 | `scripts/lint.ts` is the project's one lint entry (`bun run lint` and the rule test); a missing linter exits 2 with one clear line. |
| ct1 code-simplifier-1, -2 | `redisStore()` reused; `eachAbsent` without a cast. |
| ct3 type-design-analyzer-1 | `CustodyKid` brand minted by the keyring parser. |
| ct3 architecture-tech-lead-1 | The active key is a non-enumerable accessor; JSON, spread, `Object.assign` and `structuredClone` carry no key bytes (red first, mutation shown). |
| ct3 architecture-tech-lead-2, code-simplifier-2 | One cipher cache by kid through `keyOf`, no thunk or overloads; bytes still read only on a miss. |
| ct3 code-simplifier-1, -3 | One `advance` helper; the contract exports `RedeemAwaitingOf<P>`. |
| ct2h type-design-analyzer-1 | `audienceOfResource` reads a per-resource table each row of which is typed by its resource (red mutation shown). |
| ct2h architecture-tech-lead-1, code-simplifier-1 | `AcquisitionPath.fieldsFor`; the audited refusal reads fields only. |
| ct2f type-design-analyzer-1 | `callerAnswerOfAuthorityUnavailable` takes only the caller-safe view; passing the full error fails to compile. |
| ct2f code-simplifier-1, -2 | The section comment sits on its list; `ParkReason` alias removed. |
| docs architecture-tech-lead-1, -2 | ADR-0114 points at `BRAND_FAMILIES` and keeps decision, rules, behaviour changes and rollout; the evidence lives in this record. |

Validation: `bun run verify` 0 (host 5976, framework 4633, scripts 575, lint clean).

## Verification evidence

The evidence behind ADR-0114's items, moved here from the ADR's Verification section so the ADR states the design once. Each entry names the tests, the compile-time pins, and the mutation or red step that showed the check is not vacuous. Groups A and C also list their own verification in their commits and in the amendments they wrote.

- **Compile-time pins.** Each is an exported `Pins<[...]>` type over the shared fixture `packages/host/src/domain/__tests__/fixtures/type-pins.ts` (`Accepts`, `Refuses`, `Equals`), so a fact that stops holding fails `bun run typecheck` with TS2344 naming the tuple position. Each refusal sits beside an accepted twin, so none passes vacuously. The host typecheck covers the tests under `packages/host/src/domain`, `packages/host/src/adapters` and `packages/host/src/hitl`, where every pin lives, but not `packages/host/src/__tests__` (acceptance, handlers, matrices), which the host's `tsconfig.json` excludes; those files run under `bun test` only. The framework typecheck covers all of its tests.
- **Item 4, the gate's resource pairing.** `GateBrandPins` in `packages/host/src/domain/__tests__/capability-gate.test.ts` pin that a string is not a `ResourceAudience`, an unbranded pairing is not a `GatedCapability`, a `GatedPairing<"graph">` refuses a `dynamics` audience (the very type the gate's graph branch is checked against) and a branded graph capability spread with a `dynamics` audience is refused. Red first: before the gate narrowed per resource, `gatedOf` called with a `dynamics` audience for any capability compiled; now the same mutation in the graph branch fails TS2322 (`"dynamics"` is not `"graph"`). Mutation: with the audience's phantom resource key removed, `bun run typecheck` fails on `GateBrandPins` (TS2344). The lint rule fired on a deliberate violation: two forged casts in `packages/host/src/adapters/capability-authority.ts` were reported at their lines, and lint exited 1. With the violation removed, lint was clean.
- **Items 5, 6.** Red first, then green:
  - The domain rule: `packages/host/src/domain/__tests__/decide-redeem-step.property.test.ts` (unopenable → `custody-unopenable`, logged with the run id and kid).
  - The persisted round trip: `packages/framework/src/__tests__/authority-unavailable-error.test.ts`.
  - The run-store parse: `packages/host/src/hitl/adapters/__tests__/redis-stores.test.ts` and `packages/host/src/hitl/__tests__/run-status.property.test.ts`.
  - The HTTP and awaiting bodies: `packages/host/src/__tests__/domain/framework-error-http.test.ts` (401), the CT-2 and CT-3 acceptance rows with a retired kid (`packages/host/src/__tests__/acceptance/capability-authority.acceptance.test.ts`, `packages/host/src/__tests__/acceptance/delegated-continuation.acceptance.test.ts`), `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts`, and the client's golden body (`packages/host/src/__tests__/delegation-client-wire.contract.test.ts`, `packages/delegation-client/src/__tests__/host-wire.test.ts`).
  - Re-authorization: AS-041 in `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts` runs with the same assertions for `custody-unopenable` as for `custody-absent`.
- **Item 7.** `AuditModePins` in `packages/host/src/adapters/__tests__/capability-authority.test.ts`, so the compiler is the only assertion: each path's audit fields name exactly its mode, its `acquire` takes no argument, and a delegated path is not an app path nor the reverse. Mutation (round 4): a delegated path that built its attempt in the `app` mode failed TS2322 (`PathAttempt<"app">` is not `PathAttempt<"delegated">`), so no path can hand its acquisition the other mode's audit fields.
- **The caller-safe view.** `packages/framework/src/__tests__/authority-unavailable-error.test.ts` checks, over every generated `authority-unavailable` error, that `callerSafeAuthorityUnavailable` drops a federation rejection's `aadsts` and keeps every other field, idempotently, and that `omitAadsts` keeps a field it does not name; a compile-time pin checks the caller-safe federation cause has no `aadsts` key. Red first: a property found an `authority-unconfigured` cause carrying a smuggled `aadsts` that the caller-safe view kept; now no cause of any kind comes out with an `aadsts` key. Its `causePins` refuse, with `@ts-expect-error`, a full error's cause and a full error as caller-safe, and a literal of a cause that never carries a code, and accept the builder's answer as an `AuthorityUnavailableError`. `DetailsPins` in `packages/host/src/domain/__tests__/framework-error-http-wrapped.test.ts` refuse `FrameworkErrorDetails` built over a full error's cause and accept it over the builder's. Mutation: with the caller-safe brand removed, the framework's `causePins` go unused (TS2578) and the host's `DetailsPins` fail (TS2344).
- **The federation-rejected cause brand.** Red first: a federation rejection with an own `aadsts: undefined` was a `FrameworkError` (`isFrameworkError` answered true); now it is not, and `asFrameworkError` recovers it with no `aadsts` key (`packages/framework/src/__tests__/authority-unavailable-error.test.ts`). A property checks that `federationRejectedCause` writes the key exactly when there is a code and that every cause it builds is canonical and round-trips; `packages/host/src/domain/__tests__/acquisition-fault.property.test.ts` checks that a host fault holding an own `undefined` still projects a canonical cause. The `@ts-expect-error` pins refuse the `aadsts: undefined` literal and a literal with a code. Mutation: with the cause's brand removed, both pins go unused (TS2578): the two-variant union alone admits the illegal literal.
- **The re-authorization reason list.** Adding a reason to the framework cause, with the host unchanged, failed the host typecheck at two exhaustive matches over `ReauthorizationReason`. Adding it without listing it fails the framework typecheck at the completeness check beside `REAUTHORIZATION_REASONS`. Dropping `unknown` from `FEDERATION_REJECTION_REASONS` fails the host typecheck at the token-endpoint classifier's rows that answer it.
- **The lint family.** `scripts/__tests__/contract-brand-rules.test.ts` (ADR-0114, "Into lint"), for every row of the generator table, the authority-cause row included (owner `packages/framework/src/types/errors.ts`, three brands, no Brand literal form): every committed rule file is its row's rendering, every cast form is refused outside the owner, none in the owner or the tests, no look-alike refused.
- **No HTTP body shows the code.** `packages/host/src/__tests__/acceptance/run-failure-disclosure.acceptance.test.ts` runs a node failing `federation-rejected` with AADSTS 700212 through the real host path. Sync: the 502 body names the reason alone. Durable, after an approved gate: the stored run record holds `"aadsts":700212`, so the check is not vacuous, and neither `GET /runs/:runId` of the failed run nor a later approve's 409 carries the digits. These are every route that renders a persisted failure: the run view is the only one (`packages/host/src/http/handlers/runs.ts`, `failedRunError`), the run start answers its in-hand failure through the same disclosure, and the approve and re-authorization refusals name the run's status only. Bypassing the caller-safe view in `packages/host/src/domain/framework-error-http.ts` fails both tests.
- **Item 16.** Red first, then green:
  - The mapping: `packages/host/src/domain/__tests__/acquisition-fault.property.test.ts`.
  - The round trip and the schema refusals: `packages/framework/src/__tests__/authority-unavailable-error.test.ts`.
  - The caller's 502 body naming the reason alone: `packages/host/src/__tests__/domain/framework-error-http.test.ts`.
  - AS-005 in `packages/host/src/__tests__/acceptance/capability-authority.acceptance.test.ts` expects the code on the cause, and a unit test in `packages/host/src/adapters/__tests__/capability-authority.test.ts` checks a rejection with AADSTS 700212 reaches the node's cause as `federationRejectedCause("audience", 700212)` while the caller's disclosed answer omits the digits; dropping the code in the projection fails it.
- **Item 17.** `packages/host/src/domain/__tests__/dynamics-org-host.test.ts` checks that a parsed host's audience is exactly `https://<host>`. The `ParsedHostPins` in `packages/host/src/domain/__tests__/capability-gate.test.ts` and `packages/host/src/adapters/__tests__/graph-capability.test.ts` refuse a blank or raw host at the gate and the Dynamics handle builder.
- **The audience table (round 5).** Red first: with `audienceOfResource` matching the widened resource union under one cast, a `graph` branch answering `undefined` (no audience) compiled. With the table typed by resource, the same mutation fails TS2322 (`undefined` is not `ResourceAudience<"graph">`), and a `graph` row minting a `dynamics` audience fails TS2322 (`"dynamics"` is not `"graph"`). `GateBrandPins` pin each resource's answer type: `graph` exactly `ResourceAudience<"graph">`, `dynamics` exactly `ResourceAudience<"dynamics">` or `undefined`.
- **A refusal's fields (round 5).** Red first: `AuditModePins` stating that `AcquisitionPath<M>.fieldsFor` answers exactly `FederationAuditFields<M>` failed TS2339 before the path had it. The audited-refusal branch calls `fieldsFor` alone, so no acquisition closure is built for a refusal. Building an attempt performs no egress, so the difference is not observable at run time; the refusal tests (AS-002, FR-042, capability-without-handle) keep asserting zero egress.
- **The caller body takes the caller-safe view (round 5).** Red first: in `discloseFrameworkError`'s `authority-unavailable` arm, formatting the full error's line instead of the caller-safe view's compiled; only the runtime AADSTS test failed. With the body rendered by `callerAnswerOfAuthorityUnavailable(caller: CallerSafeAuthorityUnavailable)`, passing the full error fails TS2345. `CallerBodyPins` in `packages/host/src/domain/__tests__/framework-error-http-wrapped.test.ts` refuse the full error as the renderer's argument and accept `callerSafeAuthorityUnavailable`'s answer.
