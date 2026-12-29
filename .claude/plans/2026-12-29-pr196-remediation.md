# PR #196 review remediation (run.pr196-r1)

Four critical findings with one root cause, and fourteen advisory findings, all accepted.

**Root cause:** the handover was modelled as a lost lease. A lost lease is not renewed, and what the slice comes to is thrown away. A stopping host still owns its lease, so both were wrong: a step that ignored `ctx.signal` could outlive the lease, and a slice past `config.timeout` was put back while its step still ran.

**Repair:** `RunLease.handover` is a signal of its own beside `RunLease.signal`. The lease is renewed until `processRun` returns, and `handed-over` is an outcome of the slice.

| Finding | Fix |
|---|---|
| `code-reviewer-1`, `pr-test-analyzer-1`, `type-design-analyzer-1` (critical) | Renewal stops only for a real loss. Test: the lease is renewed past its TTL while the step ignores the stop |
| `comment-analyzer-1` (critical), `code-reviewer-2`, `architecture-tech-lead-1` | A slice past `config.timeout` settles `failed` during a handover too. ADR-0134 and `deployment.md` state what holds |
| `code-reviewer-3`, `architecture-tech-lead-2` | The worker starts to close when the shutdown starts, beside the request drain. It still lets a running sweep settle first |
| `silent-failure-hunter-1` | A failed checkpoint or spend renewal is read first and fails the run; any other error is logged with the handover |
| `silent-failure-hunter-2` | A `processRun` error is reported as always; a handover hides nothing |
| `silent-failure-hunter-3` | The handover is also asked for when `worker.close()` returns or rejects early |
| `pr-test-analyzer-2` | Host tests: a slice that finishes in time is left alone; the handover comes one `DRAIN_TIMEOUT_MS` after the shutdown started, with a request open |
| `type-design-analyzer-2` | The deadline is an `EpochMs` |
| `comment-analyzer-2`, `-3`, `-4`, `-5` | Reworded: which host must have the handover, when a slow run gets on, the lock TTL, the test comment |
| `code-simplifier-1` | One `leaseFailureDetail` again |

## Record

- Branch `fix/host-handover`, scope of the review: the whole pull request at `23abe896`. No finding was refuted.
- Policy: `pr196-p1`, all advisories accepted (first Fix Round).
- Repair group `group.handover-keeps-lease`: the four criticals. Check `project:host-test`. Declared historical red: on `23abe896` the new test "asks for a handover when the drain time is up, and holds and renews the lease until the step returns" fails, because the renewals stop. Siblings: the other place where the slice returned before its step, `config.timeout`, is repaired in the same group.
- Extra simplification: the slice's signal is `AbortSignal.any` of lease loss, handover and deadline, so there are no listeners to detach.
- Validation: `lint`, `typecheck`, `check:docs`, `check:identity-docs`, the three host test shards with Redis, `change-check --base HEAD --fix`.

# Fix Review (run.pr196-r2)

One critical finding, upheld by all three verifiers, no advisories.

- `silent-failure-hunter-1`: a used review decision that could not be cleared was taken for the stop itself during a handover, so the next host could apply it to a new review of the same gate. The slice now notes it (`SliceProgress.usedDecisionRemains`) and the run fails, as it does without a handover.
- Repair group `group.used-decision-fails-run`, check `project:host-test`. Declared historical red: on `fe8e8414` the new test "still fails a run whose used decision could not be cleared" got `handed-over`; this was observed before the repair.
- Siblings looked at, none to repair: a failed review notice and a rejection leave the decision unused, so the next host does them again from the same checkpoint; a failed event append is recorded as a checkpoint failure and already fails the run.
