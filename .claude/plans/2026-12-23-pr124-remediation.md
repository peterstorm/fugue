# PR #124 remediation: Dependabot and the weekly audit

- Branch `chore/dependabot`, scope: `.github/dependabot.yml`, `.github/workflows/audit.yml`.
- Review run: `.claude/reviews/review-and-fix-runs/db-f1`. 1 critical (upheld 3 to 0), 2 advisories, none refuted.
- Policy publication: run `db-f2p`, digest `ed729a262fedcdce264b412cf8878576e3fce69fe14a2f6e42ffe78f7a6a2c15`.

## Critical

- `silent-failure-hunter-1`: repaired, group `group.audit-covers-lockfile`.
  - DECLARED root cause: `bun audit --production` also skips optional peers, such as BullMQ and `ws`, which users install.
  - DECLARED invariant: the weekly audit checks every package in `bun.lock`.
  - No sibling declared: `audit.yml` is the only audit in this repo. `fugue-dags` PR #37 gets the same repair.
  - Check: `project:scripts-test`.
  - Historical RED: the new test fails on the reviewed workflow.

## Advisories (both accepted)

- `architecture-tech-lead-1`: the Bun pin of `audit.yml` is held equal by the ADR-0084 test, and listed in the ADR.
- `architecture-tech-lead-2`: Dependabot ignores `@types/bun`.

## Validation

Change Gate exception: `typecheck`, undecided, because `scripts/__tests__/verification-workflows.test.ts` is compiled by `tsconfig.scripts.json`; `bun run typecheck:scripts` passes.

Script tests, type check, lint, doc checks and the Change Gate.
