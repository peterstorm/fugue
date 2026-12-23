# PR #134 remediation: Azure identity and ws

- Branch `fix/identity-ws-advisories`, scope: the PR as reviewed.
- Review run: `.claude/reviews/review-and-fix-runs/id-r1`. 0 criticals, 4 advisories, none refuted.
- Policy publication: run `id-p1`, digest `81501ac74994cfca1ae7e2c1c0a416438d006a46edfad4b8b9e7d34d71cdc85f`.

## Advisories (all accepted, one changelog entry)

- `code-reviewer-1`
- `comment-analyzer-1`
- `comment-analyzer-2`
- `architecture-tech-lead-1`

`openai` declares `ws` as an optional peer, so it does not bring it in. The changelog now has a separate `ws` entry that says so and names the advisory.

## Validation

Lint, doc checks and the Change Gate. No code or dependency changes; the full suites passed on the reviewed head.
