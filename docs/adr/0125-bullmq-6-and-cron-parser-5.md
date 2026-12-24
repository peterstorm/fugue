# ADR-0125: BullMQ 6 and cron-parser 5, with the schedules read as before

## Status
Accepted (2026-12-24).

## Context

`cron-parser` 4 and the semver BullMQ 5 pins have denial-of-service advisories (GHSA-r9w7-75q6-r884, GHSA-rfgr-cjwv-66j6). Only `cron-parser` 5.10.1 and BullMQ 6 bring the fixes. Neither advisory reaches Fugue on its own: no route accepts a cron expression or a version range. Both upgrades are major.

**BullMQ 6** removes APIs Fugue does not call. What could break is data: jobs already in Redis. Against a real Redis, a job written by 5.76 was finished by 6.7 and the reverse, for waiting, delayed, prioritized and retried jobs, and for a job whose worker was killed. Each kept its checkpoint.

**cron-parser 5** changes when some expressions fire. Compared over 15,000 expressions in three time zones:

| Expression | cron-parser 4 | cron-parser 5 |
|---|---|---|
| `0 5 1 * 1-7`, a day field naming every value | the 1st | daily |
| `0 5 * * 2/7`, a weekday with a step | Tuesday and Sunday | Tuesday |
| `0 0 1,1 * *`, `0 0 * * 1-5,3` or `0 0 * * 0,7`, a value named twice | accepted | refused |
| `0 5 1-30 * 1`, days complete in some of the chosen months | Mondays in April, daily in May | daily |
| `0 0 * * *` where the clock skips midnight (Santiago, Havana, Beirut) | not that day | at 01:00 that day |
| `H * * * *` | refused | a random minute, new on each parse |
| most, near the April clock change in Lord Howe | the right time | no time, or one already gone |

The last row is a fault in version 5: it cannot step past a clock that goes back by half an hour, which only Australia/Lord_Howe does. An hourly task there would have stopped, or been enqueued without pause for half an hour.

## Decision

- `@fuguejs/framework` accepts BullMQ `^5.76.6 || ^6.7.15`, so an application chooses when it moves. The host image and the tests use 6.
- `nextFireAfter` is the only caller of `cron-parser`.
- `nextFireAfter` never answers a time that is not later than the one asked about. If the search fails and the clock goes back by part of an hour within a year, it asks again from that change.
- A day field that names every day of the chosen months is read as `*`, as before. A monthly task that silently runs daily is worse than any gain from the new reading.
- `H` is seeded with the task's id, so each process and each re-arm gets the same time.
- The other rows follow `cron-parser` 5. The weekday step and the skipped midnight were faults in 4; a value named twice is reported when the task is armed.
- CI runs the queue tests a second time on the oldest BullMQ 5 the framework accepts.

## Consequences

- A task that names a value twice is no longer armed. The scheduler logs an error that names the task, as for any invalid expression.
- `0-6` as the weekday stays a restriction, as in 4 and in other crons: `0 5 1 * 0-6` runs daily.
- Hosts on BullMQ 5 and 6 can share a queue during a rollout, and a rollback does not lose jobs.
