# PR #173 remediation

- Branch: `chore/ioredis-6`, on top of `chore/dependency-updates`. Review run: `pr173-r1`, seven reviewers. One critical finding, upheld by all three verifiers.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-ioredis6/.claude/reviews/review-and-fix-runs/pr173-p2","runId":"pr173-p2","dispositionDigest":"edac0fbf9061b01d93bd4cc4c41460fce564c6b0c54a75b36c9f96fbf09f714c"}`
- The run `pr173-p1` holds an earlier publication with the decisions of PR #170, made by mistake. `pr173-p2` replaces it.

## The critical defect

The framework says it accepts ioredis 5 and 6, and did not compile with every pair CI checks. A test named an option ioredis 5 does not have. CI stopped even earlier, on a second case of the same defect: beside BullMQ 5, which brings its own ioredis 5, the queue adapter handed over a TLS option typed by ioredis 6.

Surviving critical: `pr-test-analyzer-1`, repaired.

Declared Repair Group `group.both-ioredis-versions`:

- Root cause: the change was type-checked with one BullMQ and with one ioredis 5, not with the pairs CI installs.
- Invariant: framework source and tests use only option types that ioredis 5.10 and 6 share.
- Siblings: `silence.test.ts` and `adapter.ts` are repaired; `silence.ts` compiles with both.
- Check: `project:framework-test`, which shows the repair breaks nothing. It cannot show the defect. The old versions are checked by the last step of `verify.yml`, run by hand as well: BullMQ 5.76.6 with ioredis 6.2.0 and with 5.10.1, 186 tests each.
- Historical RED: CI run 52090505019 fails at that step on `adapter.ts`.

## Change Gate

Lint, typecheck and affected tests passed; mutation was not owed. One declared exception, `fix-proof`: The defect is a type error that appears only with BullMQ 5.76.6 or ioredis 5.10.1 installed, so no test at run time can fail without the fix. The last step of verify.yml compiles both pairs: it failed in CI run 52090505019 before the fix, and the same commands pass with it.

The five optional fixes passed their own gate, with all 6 mutants killed. One declared exception, `typecheck`: no tsconfig.json compiles `scripts/__tests__/verification-workflows.test.ts`. Strict `tsc` run on that file by hand passes.

## Advisories

The branch is stacked on PR #172, so this is its second fix round. The first publication, `pr173-p2`, deferred the eight open ones. The operator then accepted all of them: "yes, add all five". `pr173-p3` records that.

| code-reviewer-1 | dismissed | Dependabot has no security updates for Bun, as the file's header says, so the entry suppresses none. audit.yml reports high and critical advisories for every package, these included. |
| pr-test-analyzer-2 | accepted | Fixed: run the checkpointer, cache and freshness-index tests on the oldest versions in CI too. |
| pr-test-analyzer-3 | accepted | Fixed: dial through defaultIoredisFactory in the ACL test. |
| type-design-analyzer-1 | accepted | Fixed: take replyMapping out of the factory's option type. |
| comment-analyzer-1 | accepted | Fixed: refuse a Redis URL that sets another reply mapping. |
| comment-analyzer-2 | accepted | Fixed: say in the comment what happens to an unknown profile name. |
| architecture-tech-lead-1 | accepted | Fixed: same as comment-analyzer-1. |
| architecture-tech-lead-2 | accepted | Fixed: same as type-design-analyzer-1. |
| code-simplifier-1 | accepted | Fixed: same as pr-test-analyzer-3. |
