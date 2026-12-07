# PR #95 remediation (issue #78 hardening leftovers)

Branch: `fix/hardening-leftovers-78` (worktree `~/dev/agentic/fugue-hardening-78`).
Scope: the PR diff against `origin/main` (`all` reviewers, no `--files` slice).

## Round 1

- Review run: `.claude/reviews/review-and-fix-runs/rf78-r1` (7 reviewers; silent-failure-hunter and pr-test-analyzer re-issued once for incomplete read coverage).
- Engine counts: 0 surviving critical, 0 refuted critical, 8 advisory.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf78-r1-policy` (`standalone-disposition-published`).
- Defect family: `not-required` (no surviving critical).

### Advisory dispositions (all accepted)

| Finding | Decision | Fix |
|---|---|---|
| pr-test-analyzer-1 | accepted | `redis-watched-exec.test.ts`: a round aborted once, then a changed guard, settles `ok(false)` / `not-present` on round 2 with one EXEC and one UNWATCH, for `setAllIfValues` and `setNxIfPresent`. |
| type-design-analyzer-1 | accepted | Exhaustion is the gate's returned `Err` (`redisFailure(operation, new Error(WATCH_ROUNDS_EXHAUSTED))`), never a thrown `Error`; the test asserts the exported message constant. |
| architecture-tech-lead-1 | accepted | The bound moved into the `WatchGuarded` seam: every gate body is a round (`settled` or `exec-aborted`), the gate owns `WATCHED_EXEC_ROUNDS`, and `retryAbortedExec` is gone. Single-shot bodies (`compareAndRun`, checkpoint retention) settle on their first round, so no WATCH site can be unbounded. |
| comment-analyzer-1 | accepted | The scripted-client doc comment now sits on `scriptedClient`; `GUARD_VALUE` has its own line. |
| comment-analyzer-2 | accepted | ADR-0101's client-fault row drops "(the last two added by issue #78)". |
| code-simplifier-1 | accepted | `approver-authority.test.ts`: the shadowing inner binding is `audit`. |
| code-simplifier-2 | accepted | The `delegated-custody.js` imports collapsed by the `parseCustodySeconds` move are restored to origin/main's shape (7 test files). |
| code-simplifier-3 | accepted | `fixtures/custody-seconds.ts` has one type import from `run-authority-contract.js`. |

### Validation (mine, before the registered remediation)

- `bun run typecheck` 0; `bun run lint` 0 (no violations).
- `redis-watched-exec.test.ts` 11 pass; the Redis adapter suites with a live loopback Redis (`REDIS_URL`): 277 pass, 2 skip, 0 fail.
- The reformatted test files: 298 pass, 1 skip (live-Redis only), 0 fail.

## Round 2

- Review run: `.claude/reviews/review-and-fix-runs/rf78-r2` (7 reviewers; type-design-analyzer re-issued once for incomplete read coverage).
- Engine counts: 0 surviving critical, 0 refuted critical, 7 advisory.
- Policy publication: `.claude/reviews/review-and-fix-runs/rf78-r2-policy` (`standalone-disposition-published`).
- Defect family: `not-required` (no surviving critical).

### Advisory dispositions

| Finding | Decision | Fix or reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | One shared `__tests__/fixtures/stderr-capture.ts` (`withStderrCaptured`); the auth-middleware and every PID-1 throwing-logger test assert the exact fallback diagnostics, and the run prints none. |
| type-design-analyzer-1 | dismissed | Every consumer reads `redis-unavailable` as one retry-later infrastructure failure; a separate exhaustion variant widens every exhaustive `HostError` match for a distinction nothing reads. The message is an exported constant the test pins. |
| comment-analyzer-1 | accepted | This plan's round-1 row shows the real call, `new Error(WATCH_ROUNDS_EXHAUSTED)`. |
| architecture-tech-lead-1 | accepted | `approvalAttemptOf(request, ownerTeam: Team)` (decide or unauthorized) and `unknownRunAttemptOf(request)` (unknown-run or unauthorized) replace the overloads and the `undefined` sentinel; tests branch through one `attemptAtRunOf` fixture, as the service does. |
| code-simplifier-1 | accepted | `settled<SetNxIfPresentOutcome>` replaces the `as const` casts. |
| code-simplifier-2 | accepted | `CustodySecondsFault` is module-private in the test fixture. |
| code-simplifier-3 | accepted | The `custodySecondsOf` comment no longer names the test fixture. |

### Validation

- `bun run typecheck` 0; `bun run lint` 0.
- Host suite with a live loopback Redis (`REDIS_URL`): 5886 pass, 2 skip, 0 fail (before the stderr fixture move); the two stderr test files after it: 77 pass, 0 fail, no fallback lines printed.
