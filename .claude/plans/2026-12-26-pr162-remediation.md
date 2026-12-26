# PR #162 remediation

- Branch: `refactor/test-rigs-75`. Scope: every file changed against `origin/main` at `27999a14`.
- Review run: `pr162-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. No criticals.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-test-rigs-75/.claude/reviews/review-and-fix-runs/pr162-p1","runId":"pr162-p1","dispositionDigest":"fe7272fcfd72f445cb86e0b2f73fd81d52f5994b3bd226e33349072ac11fa0c8"}`

## The fix

- Every line in which the supervise loop or the adapter reports the supervisor's exit carries an `event`. Three were missing: an abnormal exit during pod shutdown, a failed wait and an unaccounted status.
- `supervisorExitLog` refuses data with an `event` of its own.
- A spawn failure after a supervisor that ran is tested to forget the old pid.
- The bot suite asserts the outcome of each click that must edit nothing.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | Every supervisor-exit line gets an event, so the advice to alert on it holds. |
| silent-failure-hunter-1 | accepted | Same defect as code-reviewer-1. |
| pr-test-analyzer-1 | accepted | A stale pid could belong to another process; the row spawns, fails to spawn, then terminates. |
| pr-test-analyzer-2 | accepted | Each of the three clicks now asserts its own outcome. |
| type-design-analyzer-1 | accepted | The data type refuses an event key, with a compile-time test. |
| type-design-analyzer-2 | accepted | Same defect as code-reviewer-1; the union gains the three missing events. |
| type-design-analyzer-3 | dismissed | The suites build their observed Redis before the world, to hold its fault controls. A decorator parameter would be handed a function that ignores its argument, so it would prove nothing. |
| comment-analyzer-1 | accepted | Same defect as code-reviewer-1. |
| comment-analyzer-2 | accepted | The ADR says what the loop logs during shutdown. |
| comment-analyzer-3 | accepted | The header is now true of every line, and names the three a healthy run has. |
| comment-analyzer-4 | accepted | The header names the production service and says only its edges are fakes. |
| architecture-tech-lead-1 | accepted | Same defect as code-reviewer-1. |
| architecture-tech-lead-2 | accepted | Same defect as type-design-analyzer-1. |
| code-simplifier-1 | accepted | One defaulting form instead of three. |
| code-simplifier-2 | accepted | The deployment already encodes the variable. |
| code-simplifier-3 | accepted | Same defect as code-reviewer-1. |

## Validation

Type checks (host with tests), lint, doc links, the full host suite and Loom's Change Gate. The framework is untouched but for its changelog.
