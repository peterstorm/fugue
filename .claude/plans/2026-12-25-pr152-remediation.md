# PR #152 remediation

- Branch: `fix/queue-default-attempts`. Scope: every file changed against `origin/main` at `f8ce5c8b`.
- Review run: `.claude/reviews/review-and-fix-runs/pr152-r1` (no criticals, none refuted)
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-queue-attempts/.claude/reviews/review-and-fix-runs/pr152-p1","runId":"pr152-p1","dispositionDigest":"7382ebd59c3bba6de1e706dbb1806e0b6a5ba1eab36074b3d938f00161cbf154"}`

## The fix

The option tests have their own file, cover options that hold undefined, and compare strictly. The comment on repeated job ids says what BullMQ does. The changelog states the real effect on human-review runs: a late retry by the sweep, not a lost run.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | A test passes every option as undefined and expects none to reach BullMQ. It fails without the fix. |
| comment-analyzer-1 | accepted | Checked in BullMQ's script: an add is ignored while the job key exists, in any state. The comment says so. |
| architecture-tech-lead-1 | deferred | Older than this change. The two queue adapters give a job without a jobId different ids. Choosing one is a public contract change with its own design and tests. |
| architecture-tech-lead-2 | accepted | The option tests are in their own file next to the queue handle. |
| code-simplifier-1 | accepted | The tests compare the option objects directly, with a strict comparison. |

## Validation

Type check, lint, the affected test files, the full suites, and Loom's Change Gate.
