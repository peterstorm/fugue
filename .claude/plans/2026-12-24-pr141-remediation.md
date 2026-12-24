# PR 141: closing the queue when Redis is gone

Branch `fix/shutdown-without-redis`. Review run `shutdown-r1` in `.claude/reviews/review-and-fix-runs`: seven reviewers over the whole branch, no critical findings, none refuted, 17 advisories. Decisions: run `shutdown-p1`, digest `c16be17bbbfb8a19ce2700e75906ef553fb3cafe0e0060c14d3ab7517713cee7`.

## Advisories

- `code-reviewer-1`: Accepted: the close now gives Redis one second to connect before it forces.
- `code-reviewer-2`: Accepted: giving up now drops the connections, checked against real BullMQ.
- `silent-failure-hunter-1`: Accepted: queue closes and the shared quit are bounded the same way.
- `silent-failure-hunter-2`: Accepted: giving up now drops the connections, checked against real BullMQ.
- `silent-failure-hunter-3`: Accepted: the rejection names the running-job count.
- `silent-failure-hunter-4`: Accepted: warning, doc and changelog name the stalled-job check and its limit.
- `pr-test-analyzer-1`: Accepted: a real-worker test counts jobs that returned or threw.
- `pr-test-analyzer-2`: Accepted: a real-worker test loses Redis during the close.
- `type-design-analyzer-1`: Accepted: only the worker's events are handed out.
- `comment-analyzer-1`: Accepted: the rejection now drops the connections and the docs say so.
- `comment-analyzer-2`: Accepted: the doc states both conditions.
- `comment-analyzer-3`: Accepted: warning, doc and changelog name the stalled-job check and its limit.
- `comment-analyzer-4`: Accepted: the comment is limited to when Redis is there.
- `architecture-tech-lead-1`: Accepted: the close now gives Redis one second to connect before it forces.
- `architecture-tech-lead-2`: Accepted: the port documents its outcomes for both adapters.
- `architecture-tech-lead-3`: Accepted: giving up now drops the connections, checked against real BullMQ.
- `code-simplifier-1`: Accepted: one promise owns the timer.

## Checks

- `bun test src/queue-bullmq/` with Redis, on BullMQ 6.7.15 and 5.76.6; the framework suite; lint; type check; doc checks.
- The real host after SIGTERM, with Redis lost before and just after the signal.
- `loom helper change-check --base HEAD`

## Not fixed here

- When Redis goes silent and leaves its connections open, the host still waits on one of its own Redis calls, before it closes the queue.
- BullMQ 5 leaves an unhandled rejection when a worker that never connected is closed. BullMQ 6 does not.
