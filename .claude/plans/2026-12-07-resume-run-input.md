# resumeRun passes the run's DAG input (issue #57)

Branch `fix/resume-dag-input`.

## Finding on today's main

The host's queued HITL path no longer loses the input: the run's input is seeded into the durable checkpoint at acceptance (`seedRunCheckpoint` in `run-executor.ts` calls `compileDagToMachine(dag, input)`) and every slice resumes from it. The framework's public `resumeRun` still passed `undefined`. Fixed by taking the input in `runDag`'s order.

## Review round 1 (standalone review `rf-57-r1`; 7 reviewers, 0 critical, 2 advisory)

| # | Finding (reviewer) | Disposition |
|---|---|---|
| 1 | `resumeRun` is now a pass-through over `runDag` + `resume` (architecture) | deferred to #74 (framework API revision): deprecating or deepening it (for example refusing a `runId` other than `ctx.runId`) changes the public interface |
| 2 | ADR-0021 states the superseded signature first (architecture) | fixed: the bullet states the corrected contract; the amendment keeps the history |

## Review round 2 (standalone review `rf-57-r2d`, after merge; 7 reviewers, 0 critical, 4 advisory)

Run over the PR's two commits replayed onto main before the merge: once merged, the PR tip is an ancestor of `origin/main`, so a review from it freezes an empty diff.

| # | Finding (reviewer) | Disposition |
|---|---|---|
| 1 | The host acceptance test's header narrates the host path as "handed undefined" (comment) | fixed: it names the symptom the test guards, not a defect history |
| 2 | The plan cites `run-executor.ts:177` (comment) | fixed: it names `seedRunCheckpoint` / `compileDagToMachine` |
| 3 | No `resumeRun` test for a stale checkpoint output (pr-test) | dismissed: `resumeRun` forwards to `runDag`, whose resume validation is tested; the equivalence property pins the forwarding |
| 4 | `runId` separate from `ctx.runId` is a representable mismatch (type-design) | deferred to #74, as round 1 #1 |

## Distill

Applied while writing the tests: the A→B→C DAG two existing tests hand-built became one shared `linearDag(id, log)` builder, which also retired a baselined duplicate. Nothing else in scope: `resumeRun` is one expression.
