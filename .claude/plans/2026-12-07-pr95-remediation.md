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
| type-design-analyzer-1 | accepted | Exhaustion is the gate's returned `Err` (`redisFailure(operation, WATCH_ROUNDS_EXHAUSTED)`), never a thrown `Error`; the test asserts the exported message constant. |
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
