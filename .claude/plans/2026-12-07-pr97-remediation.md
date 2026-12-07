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

Validation: `check:identity-docs` 0; `bun test scripts/` 500 pass, 1 skip, 0 fail; typecheck, lint and `check:docs` 0; the bearer test 16 pass.
