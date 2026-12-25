# PR #146 remediation

- Branch: `fix/thin-init-stop`. Scope: every file changed against `origin/main` at `e2bb6a98`.
- Review run: `.claude/reviews/review-and-fix-runs/standalone-review-pr146-r1` (no criticals, none refuted)
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-init-stop/.claude/reviews/review-and-fix-runs/pr146-p1","runId":"pr146-p1","dispositionDigest":"4712eccdc221995a413356da98916a9d9199961db2f35ec2cebcf5c597b57665"}`

## The fix

The upper bounds and the warning about a too-short grace are now part of the pure parse. The thin-init reports a supervisor that fails its stop, and says what it knows of its children when the grace ends. The real binary is tested without a namespace too, so CI cannot skip its exit codes and timers.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | Both variables now have an upper bound that a timer accepts. An out-of-range value falls back with a warning in the thin-init and is refused by the host config. |
| silent-failure-hunter-1 | accepted | A non-zero supervisor exit during pod shutdown is now logged as a warning with its code. |
| silent-failure-hunter-2 | accepted | The log at the end of the grace now carries what a last reap found, including unknown, and no longer claims that children were running. |
| pr-test-analyzer-1 | accepted | The real binary runs through a crash loop in a test that expects exit code 1. |
| pr-test-analyzer-2 | accepted | Three cases run the real binary without a namespace: a slow stop, the end of the grace and a crash loop. |
| pr-test-analyzer-3 | accepted | The rule is now a typed warning from the pure parser, with example and property tests. The shell only logs it. |
| type-design-analyzer-1 | accepted | Both variables now have an upper bound that a timer accepts. An out-of-range value falls back with a warning in the thin-init and is refused by the host config. |
| type-design-analyzer-2 | accepted | The check now compares with the whole stop budget, drain plus teardown, and the docs and message say so. |
| type-design-analyzer-3 | accepted | The stop reason is matched exhaustively. |
| comment-analyzer-1 | accepted | Comment corrected. |
| comment-analyzer-2 | accepted | Comment corrected. |
| comment-analyzer-3 | accepted | Comment corrected. |
| comment-analyzer-4 | accepted | Comment corrected. |
| comment-analyzer-5 | accepted | Comment corrected. |
| comment-analyzer-6 | accepted | Test renamed. |
| comment-analyzer-7 | accepted | The changelog now states the rule and gives 50 seconds as the value for the default drain. |
| architecture-tech-lead-1 | accepted | The rule is now a typed warning from the pure parser, with example and property tests. The shell only logs it. |
| architecture-tech-lead-2 | accepted | The check now compares with the whole stop budget, drain plus teardown, and the docs and message say so. |
| architecture-tech-lead-3 | dismissed | Both readers use Number(), require an integer and share their bounds and default. They differ only on an empty value, which the supervisor refuses at boot, so no pod runs with two different drains. Falling back in PID 1 and refusing in the supervisor is deliberate. |

## Change Gate

Exception: the typecheck step is undecided for test files under `packages/host/src/__tests__`, which have no tsconfig of their own.

Correction, made with PR #147: the registered reason says that `typecheck:scripts` compiles these files. It does not, and no project command does.

## Validation

Type check, lint, docs check, the script tests, the full host suite in two shards, and Loom's Change Gate.
