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
