# PR 120 remediation: a reviewer can read the whole output they approve

- Branch: feat/review-output, reviewed at f67df337 against main.
- Review run: .claude/reviews/review-and-fix-runs/review-20261223-pr120-r1 (7 reviewers): 0 criticals, 25 advisories, 0 refuted.
- Advisory decisions: .claude/reviews/review-and-fix-runs/policy-20261223-pr120-r1, digest 1e52f76d115d5894b5083ad7ed4588aeabcd6c63efb94a6b804b36e4a22e3a5b.

## Accepted (25)
| Advisory | Fix |
|---|---|
| silent-failure-hunter-1, architecture-tech-lead-1, code-simplifier-4 | Card and route share one encoding, so a Map's entries show on the card. |
| code-reviewer-3, silent-failure-hunter-2, type-design-analyzer-1, architecture-tech-lead-2 | A run that leaves its gate between the two reads is read again; only an unchanged status over another checkpoint is a torn record. |
| pr-test-analyzer-1, -2 | A two-gate run, a reroute, a failing store and a missing record are tested. |
| architecture-tech-lead-3, -4, type-design-analyzer-2 | The reader takes the run id it reads; the checkpoint parser has its own module; the review path takes a RunId. |
| code-simplifier-1, -2, -3 | One clock check, one export and one mutable variable fewer. |
| code-reviewer-1, -2, comment-analyzer-1 to -8 | data-handling, deployment, Teams guide, ADR-0123, config and comments; the encoding test holds a Date. |

## Deferred, dismissed, critical repairs
None.

## Validation
Lint, typecheck, docs checks, every package's tests, and the Change Gate.

## Change Gate exception
- typecheck, undecided: the host's tsconfig leaves src/__tests__ out, so no config compiles the three changed route
  test files. Compiled once with a temporary config, they and
  their fixtures show 8 older errors, none on a line this change wrote. bun test runs them.
