# PR #180 remediation

- Branch: `chore/hono-5-oracledb-26`. Review run: `pr180-r1`, seven reviewers. No critical findings.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-hono5/.claude/reviews/review-and-fix-runs/pr180-p1","runId":"pr180-p1","dispositionDigest":"b70cd9192fd074dbdac5f351625bc913b1f6ce2b3e26f237b2d56a7c2ea4000c"}`
- Validation: the affected tests, typecheck (host tests included), lint, docs, and the new CI step run by hand in a fresh clone.

## Change Gate

One declared exception, `typecheck`: the gate finds no tsconfig.json that compiles `scripts/__tests__/verification-workflows.test.ts`, because `tsconfig.scripts.json` does. `bun run typecheck` compiles it with that file and passes, and so does `tsc` over the host's tests.

## Advisories

| silent-failure-hunter-1 | accepted | Fixed: the log names the kind of a framework error thrown as a value. |
| pr-test-analyzer-1 | accepted | Fixed: the Oracle job runs its smoke again on oracledb 7.0.0. |
| architecture-tech-lead-1 | accepted | Fixed: same as pr-test-analyzer-1. |
