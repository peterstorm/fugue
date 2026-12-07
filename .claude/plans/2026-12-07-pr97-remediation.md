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
