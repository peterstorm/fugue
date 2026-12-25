# PR #151 remediation

- Branch: `chore/unchecked-index`. Scope: every file changed against `origin/main` at `bb17e709`.
- Review run: `.claude/reviews/review-and-fix-runs/pr151-r1` (no criticals, none refuted)
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-strict-index/.claude/reviews/review-and-fix-runs/pr151-p1","runId":"pr151-p1","dispositionDigest":"98248a6e43d40b069a2ab6b6fa7bd5dceca37f11218ba62c20fe16e6d21715e0"}`

## The fix

An unreachable guard is gone from the fake Oracle capability, the Map scan is one expression, and two tests pin line and entry numbers.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | The SQL parser admits only SELECT and WITH statements, so the guard could not be reached. It is removed, and the lookup takes the parsed SQL type. |
| pr-test-analyzer-2 | accepted | The malformed-line test asserts line 2. |
| code-simplifier-1 | accepted | mapFrames is one flatMap, reversed. A new test pins the entry numbers and the order. |

## Validation

Type check, lint, docs check, the affected test files, the full suites, and Loom's Change Gate.
