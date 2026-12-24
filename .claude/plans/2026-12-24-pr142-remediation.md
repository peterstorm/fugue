# PR #142 remediation

- Branch: `fix/shutdown-silent-redis`. Scope: every file changed against `origin/main` at the reviewed commit.
- Review run: `.claude/reviews/review-and-fix-runs/silent-r1`
- Policy run: `silent-p1`, digest `0da109339cb496c780743cd54c8d6a8a3d1f52bdfc93884cb0a73e0934845415`

## Criticals (all repaired, none refuted)

| Finding | Repair group | Check |
|---|---|---|
| code-reviewer-1 | group.late-write | project:redis-silence-host |
| code-reviewer-2 | group.silence-window | project:redis-silence-queue |
| comment-analyzer-1 | group.silence-window | project:redis-silence-queue |

**group.late-write** (DECLARED). Root cause: ioredis keeps a timed-out command in its offline queue and sends it once connected. Invariant: the host and supervisor never send a command after reporting it as failed. The offline queue is off, and `ensureConnected` waits up to one second before a command is issued. Historical RED: with the offline queue on, the stand-in server receives the SET after the caller was told it failed.

**group.silence-window** (DECLARED). Root cause: the first check may come right after a write, so three checks guarantee ten seconds, not fifteen. Invariant: a connection is not dropped before more than ten seconds of silence. Four checks are needed now. Historical RED: the bound is exactly 10,000 ms with three checks.

## Found while repairing, not a review finding

A failed UNWATCH disabled guarded writes on the connection until the process restarted. The command timeout made one failover enough to cause it. The connection is now replaced, which clears its WATCH state.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-3 | accepted | The connector forwards path and family as ioredis did. Sentinels were never part of the declared connection type. |
| silent-failure-hunter-1 | accepted | Same defect as code-reviewer-1: these clients no longer use the driver's offline queue. |
| silent-failure-hunter-2 | accepted | The subscriber client has no command timeout, and a comment says why. |
| silent-failure-hunter-3 | accepted | The subscriber ping is removed: nothing subscribes in production (ADR-0064). A comment names what a future subscriber needs. |
| pr-test-analyzer-1 | accepted | redis-silence.test.ts runs the real driver through ping timeout, reconnect and unanswered QUIT. |
| pr-test-analyzer-2 | accepted | A test checks that the connector opens with a TLS handshake. An unanswered TLS connection was checked by hand, since a committed key would be needed. |
| pr-test-analyzer-3 | accepted | A test holds the guaranteed silence above ten seconds. |
| pr-test-analyzer-4 | accepted | A real-backend test closes the socket while QUIT is pending. |
| pr-test-analyzer-5 | accepted | A test holds a sweep open, then releases it within the deadline. |
| pr-test-analyzer-6 | accepted | A test makes telemetry and Redis fail together. |
| type-design-analyzer-1 | dismissed | One internal constant is the only production value, and a test now holds its bound. A branded constructor would add a concept without another caller. |
| type-design-analyzer-2 | accepted | Renamed to probeRedis, and its comment states the calling rule. |
| type-design-analyzer-3 | accepted | The host has one named predicate for the timeout text, held to the real driver by a test. The other text is no longer matched there. |
| comment-analyzer-2 | accepted | The gap is closed in code, so the statement now holds. |
| comment-analyzer-3 | accepted | Comment rewritten. |
| comment-analyzer-4 | accepted | Comment rewritten. |
| comment-analyzer-5 | accepted | Comment rewritten. |
| comment-analyzer-6 | accepted | The changelog limits the sentence to the host's own connection. |
| architecture-tech-lead-1 | accepted | Same defect as code-reviewer-2: four checks guarantee fifteen seconds, and a test holds the bound. |
| architecture-tech-lead-2 | accepted | One predicate, and a real-driver test that needs no Redis. |
| code-simplifier-1 | dismissed | The two rules now differ: the host's client reports only an unanswered QUIT, the queue's is already bounded by closeOrDrop. Sharing would widen the framework's public surface. |

## Validation

Type check, lint, docs check, all framework and host suites, queue suites on BullMQ 5 and 6 against real Redis, host suites against real Redis, the real host through silent and lost Redis and a failover, the approval flow, and Loom's Change Gate.
