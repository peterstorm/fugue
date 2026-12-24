# PR #139 remediation: BullMQ 6 and cron-parser 5

- Branch chore/bullmq-6-cron-parser-5, scope: the PR as reviewed.
- Review run: `.claude/reviews/review-and-fix-runs/bullmq6-r1`. 1 critical, upheld by 3 of 3 checkers; 13 advisories, none refuted.
- Policy publication: run bullmq6-p1, digest 6bfbc45a52c7063cf6285d848ba451038dff7763364d25f7c73a049f1e6574b6.

## Critical: comment-analyzer-1, repaired

Repair group group.part-hour-clock-change (DECLARED).

- Root cause: cron-parser 5 rounds to the start of the local hour after adding an hour. Where the clock goes back by half an hour (Australia/Lord_Howe) that lands on or before the starting instant, so the search never ends or answers a past time.
- Invariant: `nextFireAfter` answers a time later than the one asked about, or an error; a search that cannot pass such a change is asked again from the change.
- Siblings: none. `nextFireAfter` is the only caller of cron-parser.
- Check: project:framework-test. Historical RED: the Lord Howe cases in scheduler-next-fire.test.ts return no time, or an earlier one, without the repair.

## Advisories

- `code-reviewer-1`, accepted: True. Reading a list per candidate month is a quirk of version 4 that no crontab reader expects. The rule is now 'names every day of the chosen months' (so 1-30 with 4,6 is a wildcard again), and the remaining difference is listed in the ADR and changelog.
- `pr-test-analyzer-1`, accepted: Tests on manual time remove, stop and change a task partway through a stepped wait and look at the live timers.
- `pr-test-analyzer-2`, accepted: The 4,7 case is added; the day count now takes the longest chosen month.
- `pr-test-analyzer-3`, accepted: The #, L and last-day schedules are pinned by a table of dates.
- `pr-test-analyzer-4`, accepted: A test arms a refused cron beside a good one. The error line now names the task.
- `pr-test-analyzer-5`, accepted: CI runs the queue typecheck and tests again on BullMQ 5.76.6, the oldest accepted version, pinned to the peer range.
- `type-design-analyzer-1`, accepted: True. A day field is a wildcard when every day is a member, not by its length.
- `comment-analyzer-2`, accepted: True, and an improvement over version 4. Listed in the ADR and changelog, with a Santiago test.
- `comment-analyzer-3`, accepted: Both texts now name overlapping ranges and Sunday as 0 and 7; both are tested.
- `architecture-tech-lead-1`, accepted: True. The weekday rewrite is skipped when # is used, with a test.
- `architecture-tech-lead-2`, accepted: Each step now reads the clock against the due time, and a timer that wakes early no longer arms the same time again. Both tested.
- `architecture-tech-lead-3`, accepted: Same CI step as pr-test-analyzer-5.
- `code-simplifier-1`, accepted: The assertion proved nothing and is gone.

## Validation

- Version 4 against this branch around both clock changes in Lord Howe, Copenhagen and Santiago: no failure and no past time is left. The differences left are in ADR-0125.
- Scheduler tests, workflow tests, lint, doc checks, typecheck. The BullMQ 5 step was run as written against a real Redis.
- Change Gate exception: `typecheck`, undecided, because `tsconfig.scripts.json` compiles the workflow test; `bun run typecheck:scripts` and the framework typecheck pass.

## Split of the scheduler

The Change Gate's lint refused two functions that were already too long on main (`createCronScheduler`, 219 lines, and `resolveDependents`). The scheduler is now four modules: task-timers.ts (one timer per task), fire-chain.ts (fire, retry, wait for the next), dependents.ts and markers.ts. The public interface is unchanged. Two things a caller can see: the log line for a refused cron is one line instead of two, and `stop()` no longer leaves a timer behind when a fire is under way.
