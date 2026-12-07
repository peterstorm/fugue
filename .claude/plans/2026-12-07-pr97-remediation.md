# PR #97 remediation (issue #42: settle the identity chain against the redesign)

Branch: `docs/identity-chain-triage-42` (worktree `~/dev/agentic/fugue-identity-triage-42`). Scope: the PR diff against `origin/main`, `all` reviewers.

## Round 1

- Review run: `.claude/reviews/review-and-fix-runs/rf42-r1` (code-reviewer and type-design-analyzer re-issued once for incomplete read coverage). Engine counts: 0 surviving critical, 0 refuted critical, 9 advisory.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf42-r1-policy`. Defect family: `not-required`.

| Finding | Decision | Fix |
|---|---|---|
| pr-test-analyzer-1 | accepted | `user-bearer-not-retained.test.ts` flags any reachable string that contains the bearer or its payload segment (`bearerCopiesIn`); proven against a copy embedding `Bearer <jwt>`, a JSON copy and the payload alone. |
| type-design-analyzer-1 | accepted | `IDENTITY_DOCS` is built by `identityDocSet` from a record keyed by path: a duplicate cannot compile. |
| type-design-analyzer-2 | accepted | `SEQUENCE_DOC` is one constant outside the record, whose class type excludes `sequence-doc`. |
| type-design-analyzer-3 | accepted | `proseBan` builds every prose pattern with the identifier guard; a corpus test runs every prose entry. |
| comment-analyzer-1 | accepted | The bearer test's header and `ORIGIN_FIELDS_ARE_STRINGS` comment say what the type pins prove and what the value checks prove. |
| comment-analyzer-2 | accepted | The runbook and evidence template say R-7/R-8 check the realm package's full-scope pin and `teams` mapper (ADR 0062), applied alongside R1 to R6. |
| comment-analyzer-3 | accepted | Spike banners: superseded by the redesign (2026-12-02), later functional-test pointers added 2026-12-07. |
| architecture-tech-lead-1 | accepted | `RULES_OWED: Record<DocClass, …>` drives the linter, the CLI count and the test. |
| code-simplifier-1 | accepted | Same fix as architecture-tech-lead-1. |

Validation: `check:identity-docs` 0 (13 docs); `bun test scripts/` 451 pass, 1 skip, 0 fail; typecheck 0; lint 0; the bearer test 2 pass.

## Round 2

- Review run: `.claude/reviews/review-and-fix-runs/rf42-r2`. Engine counts: 0 surviving critical, 0 refuted critical, 10 advisory, all accepted.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf42-r2-policy`. Defect family: `not-required`.

| Finding | Fix |
|---|---|
| silent-failure-hunter-1, pr-test-analyzer-2, architecture-tech-lead-2 | `stringsIn` walks every own key (`Reflect.ownKeys`), Map keys and values and Set members, once per object; any other object throws, so an unwalkable container never passes silently. |
| pr-test-analyzer-1 | A positive control: `bearerCopiesIn` finds exactly one copy in 12 leak shapes and none in a clean value. Making `stringsIn` return `[]` fails 13 tests. |
| type-design-analyzer-1 | `IdentityDoc` is branded (only `SEQUENCE_IDENTITY_DOC` and `identityDocSet` make one), and `lintIdentityDoc` refuses a listed doc at `SEQUENCE_DOC` (`sequence-doc-misclassed`), covering a widened key the type cannot. |
| architecture-tech-lead-1 | `RULES_OWED: Record<DocClass, RuleSet>`, `RuleSet = claims \| status \| status-and-hops`. |
| code-simplifier-1 | `allTextBan` beside `proseBan`. |
| code-simplifier-2 | `STATUS_DOCS`, derived from `RULES_OWED`, used by the CLI and the test. |
| comment-analyzer-1, -2 | Test title and script header wording. |

Validation: `check:identity-docs` 0; `bun test scripts/` 454 pass, 1 skip, 0 fail; typecheck, lint and `check:docs` 0; the bearer test 16 pass.

## Distill apply pass (after round 2)

- Moves: `allTextBan` spreads its argument (delete incidental code); one `heading` per chain loop pass and one `mintingOrigin` (same-change duplication); `cleanDocSet` before its first use (altitude).
- Wrongness found and fixed (red-then-green, 22 new failing tests first): the lint's table detection did not follow GFM. A one-hyphen delimiter, a pipe-less row, a loose pipe line above a header, or mismatched header/delimiter cell counts let a rendered status matrix or hop table skip its checks. The block scanner now decides table structure once, per GFM, and `tablesOf` groups by header.

## Round 3

- Review run: `.claude/reviews/review-and-fix-runs/rf42-r3`. Engine counts: 0 surviving critical, 0 refuted critical, 14 advisory, all accepted.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf42-r3-policy`. Defect family: `not-required`.
- The round's architecture finding replaced round 2's guard machinery. A doc's class is derived from its path (`docClassOf`: `SEQUENCE_DOC` first, then a path-keyed record), so the brand, casts, key guard and `sequence-doc-misclassed` problem are deleted and misclassification is unrepresentable where a doc is linted. `DocClass` is the one vocabulary (no `RuleSet`). The GFM scanner is `scripts/markdown-blocks.ts` with its own conformance tests (`Scan.open` one field, the delimiter row its own block kind, delimiter cells computed once).
- Tests: a loose pipe row's PENDING cell is gated per cell; quoted matrices are checked; a quoted line after an unquoted matrix is not its row.
- Docs: the runbook's R-7/R-8 sentence; the test-tenant rule stated once per status matrix instead of in 21 cells.
- Identifiers replaced: rounds 1 and 2's `identityDocSet`, the branded `IdentityDoc`, `SEQUENCE_IDENTITY_DOC`, `RULES_OWED` and `RuleSet` gave way to `LISTED_DOCS`, `docClassOf`, `DocClass` and the path-and-class `IdentityDoc` (itself replaced in round 4).

Validation: `check:identity-docs` 0; `bun test scripts/` 500 pass, 1 skip, 0 fail; typecheck, lint and `check:docs` 0; the bearer test 16 pass.

## Round 4

- Review run: `.claude/reviews/review-and-fix-runs/rf42-r4`. Engine counts: 0 surviving critical, 0 refuted critical, 13 advisory, all accepted.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf42-r4-policy`. Defect family: `not-required`.
- `IDENTITY_DOCS` and `STATUS_DOCS` are lists of paths (`IdentityPath[]`); the `IdentityDoc` pair type is gone, and a class is only ever `docClassOf(path)`.
- `docClassOf` and the doc list are concrete over `LISTED_DOCS` (`docClassIn` and `identityPathsIn` are gone). The `Listing` type refuses, at compile time, a listing that names `SEQUENCE_DOC` or gives another doc the sequence class, pinned by `@ts-expect-error` tests.
- What a class owes is one function, `rulesOwedBy` (`DocClass` to its ordered rule list); `lintIdentityDoc` runs it and `STATUS_DOCS` is read off it. The mapping is no longer restated in the script header, the `DocClass` comment or the ADR-0103 amendment.
- The prose ban's `word` field is read by the prose-ban corpus test and is what `proseBan` builds the pattern from; kept, and commented.
- Scanner: the `table` tag on table lines is gone (a row joins the latest table); the header says a code fence ends a table.
- Bug fixed, red first: `blankCodeSpans` now reads GFM backtick-run spans, so a double-backtick span (``` ``unwired`` ```) is blanked whole and no longer flagged by the `unwired` ban.
- Scanner tests: a prose line above a header, double-backtick and unmatched backtick spans, CRLF, a `~~~` fenced table, a code fence ending a table.
- Docs: the evidence template's R-8 row gives each mapper field its own expectation; the provisioning runbook defines R-7/R-8 only in §6.1 and §6.3 and points at them elsewhere.

Validation: `check:identity-docs` 0; `bun test scripts/` 508 pass, 1 skip, 0 fail; typecheck, lint and `check:docs` 0; the bearer test 16 pass.

## Round 5

- Review run: `.claude/reviews/review-and-fix-runs/rf42-r5`. Engine counts: 0 surviving critical, 0 refuted critical, 11 advisory, all accepted.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf42-r5-policy`. Defect family: `not-required`.
- Exemptions bear on the claim (red first: 9 new tests failed on the sentence-wide exemption). `unlessSentenceMatches` became `unlessNear: { within, before?, after? }`, a window of at most four words inside the claim's sentence, a link's target not read. Token exchange: 4 words, a passive participle only after the exchange (so "The realm token exchange replaced the old flow" is a claim); "as the user": 4 words either side; rotation: the claim is the rotation word itself, negated within the 2 words before it. Every real doc passes unchanged; the test example "History: user runs went through a Keycloak token exchange." is now flagged, and the real docs' three shapes are pinned as exempt.
- `rulesOwedBy` returns rule names; `RULES: Record<RuleName, Rule>` gives each its check; `STATUS_DOCS` (renamed `STATUS_MATRIX_DOCS` in round 6) reads the `status-matrix` name, and a test pins it to the six expected paths.
- Every `Problem` variant's `path` is an `IdentityPath`, `missing-doc` included; `lintIdentityDocSet` and `runCli` read docs by `IdentityPath`.
- A prose ban stores only its word; `patternOf` builds the guarded pattern where it is read. The `ProsePattern` brand and its cast are gone.
- Scanner: `parseMarkdown(text)` gives `{ blocks, tables, sectionTables(heading) }`, parsed once per doc and handed to every rule; `blocksOf`, `tablesOf` and `sectionUnder` are internal. The header names each export and its reader. One `standalone` helper replaces the repeated `withBlock(closeOpen(scan), block)`.
- `cellsOf` edge cases pinned (a trailing escaped pipe, `||`, `| |`, a pipe-less row, a lone `\|`): green on first run, no fix needed.
- The bearer walker moved to `packages/host/src/__tests__/fixtures/secret-walk.ts` as `stringsContaining(value, secrets)`, its positive controls to `packages/host/src/__tests__/secret-walk.test.ts`; the FR-004 file keeps its scenarios. Making the walk return `[]` fails 14 of the 16 control tests.
- ADR-0103 amendment: status wording, the obligations shape, `parseMarkdown`, the windowed exemption.

Validation: `check:identity-docs` 0; `bun test scripts/` 538 pass, 1 skip, 0 fail; typecheck, lint and `check:docs` 0; the bearer and walker tests 18 pass.

## Round 6

- Review run: `.claude/reviews/review-and-fix-runs/rf42-r6`. Engine counts: 0 surviving critical, 0 refuted critical, 9 advisory, all accepted. code-reviewer and silent-failure-hunter returned no findings; the review converged.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf42-r6-policy`. Defect family: `not-required`.
- Scanner: indentation is trimmed on purpose. The header says why (it errs toward checking more, and list continuations are indented too), and a conformance test pins a four-space-indented table and sentence read as if unindented.
- The secret walk reads a Map or Set only by its exact prototype: the intrinsics, plus the domain's frozen copies (`frozenMapOf`, `frozenSetOf`), which a run's access holds and which add no state beyond their entries. Any other subclass is refused, red first: a Map subclass and a Set subclass with a `#field` holding the secret now throw. Allowing only the intrinsics refused the real FR-004 scenario's `FrozenMap`, hence the two audited prototypes. The controls also find the secret inside a frozen Map and Set.
- auth.md and team-security-and-capabilities.md say what the cells actually read: every Deployed cell "No evidence recorded", every Live-verified cell that or "No: test-tenant functional run only". data-handling.md, the runbook and spike 4 quote no cell wording, so they needed no change.
- The FR-004 recording lifecycle's comment names the shared `lifecycleFake` fixture instead of a dangling owner.
- What a statement is lives only in the scanner: the banned-claim rule reads each of `segmentsOf(block)`, and the sentence end no longer cuts at a pipe. Red first: a prose pipe no longer shortens an exemption's window.
- The ADR-0103 amendment keeps only the exemption decision (an exempt word within a small window, on a named side, in the claim's sentence) and points at `BANNED` for the words and numbers.
- `cellsOf` is internal; its edge cases are pinned through a parsed table's header and rows and a loose pipe row's segments. `STATUS_DOCS` is `STATUS_MATRIX_DOCS`, since it includes the sequence doc.
- One match on `reads`: `claimsIn(ban, text)` replaces `patternOf` and `readBy`, and the coverage test reads it.
- `tablesOf` formatting.

Validation: `check:identity-docs` 0; `bun test scripts/` 541 pass, 1 skip, 0 fail; typecheck, lint and `check:docs` 0; the bearer and walker tests 22 pass; full `bun run verify` 0.
