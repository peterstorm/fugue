# PR #135 remediation: test-only advisories

- Branch `chore/test-tool-advisories`, scope: the PR as reviewed.
- Review run: `.claude/reviews/review-and-fix-runs/au-r1`. 0 criticals, 9 advisories, none refuted.
- Policy publication: run `au-p1`, digest `2561b9a18ba08821d99d7aa449856413aa24b97a028dfe746c5d50d1c9e1107a`.

## Advisories

- `code-reviewer-1`, deferred: True and stated in the PR. cross-spawn and zod 4.3.6 come in through Loom, a development dependency; they need a Loom update, outside this PR.
- `silent-failure-hunter-1`, accepted: The guard walks bun.lock from what the workspaces ship, through indirect, peer and aliased dependencies.
- `pr-test-analyzer-1`, accepted: One table maps each ignored ID to its package; the audit command must match it exactly.
- `pr-test-analyzer-2`, accepted: The existing lint rule against importing xlsx now covers exceljs, unzipper and jszip too.
- `pr-test-analyzer-3`, accepted: The guard walks bun.lock from what the workspaces ship, through indirect, peer and aliased dependencies.
- `type-design-analyzer-1`, accepted: One table maps each ignored ID to its package; the audit command must match it exactly.
- `architecture-tech-lead-1`, accepted: The guard walks bun.lock from what the workspaces ship, through indirect, peer and aliased dependencies.
- `architecture-tech-lead-2`, accepted: One table maps each ignored ID to its package; the audit command must match it exactly.
- `code-simplifier-1`, accepted: jsonMapping replaces the copies.

ADR-0088 describes the wider lint rule and the guard on the ignores.

## Validation

- Workflow tests, all script tests, Excel tests, lint, doc checks.
- Mutations: an indirect `exceljs` under a shipped package, and an extra ignored ID, each fail one test. A production import of `exceljs` fails lint.
- Change Gate exception: `typecheck`, undecided, because `tsconfig.scripts.json` compiles this test file; `bun run typecheck:scripts` passes.
