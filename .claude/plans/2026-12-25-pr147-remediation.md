# PR #147 remediation

- Branch: `fix/supervisor-open-requests`. Scope: every file changed against `origin/main` at `357ee4a7`.
- Review run: `.claude/reviews/review-and-fix-runs/pr147-r1` (no criticals, none refuted)
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-open-requests/.claude/reviews/review-and-fix-runs/pr147-p1","runId":"pr147-p1","dispositionDigest":"f0a46568936b02fe0e7320848c4e932ac267ae0c2f64fe378730e11544c0641f"}`

## The fix

An aborted boot and an unclean worker exit are logged as what they are, the drain deadline really closes the connections, and a request during shutdown mints no credential. The tests share one lifecycle fake.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | ADR-0065 and the port comment now describe a supervisor that is signalled on its own. Nothing in the platform does that, so the two cases stay one. |
| code-reviewer-2 | accepted | The boot wait returns ready, timed-out or pod-stopping, matched exhaustively, and an aborted boot is logged as what it is. |
| silent-failure-hunter-1 | accepted | An exit without code 0 during the shutdown is a warning that says the runs may be cut off. |
| silent-failure-hunter-2 | accepted | The boot wait returns ready, timed-out or pod-stopping, matched exhaustively, and an aborted boot is logged as what it is. |
| type-design-analyzer-1 | accepted | The boot wait returns ready, timed-out or pod-stopping, matched exhaustively, and an aborted boot is logged as what it is. |
| type-design-analyzer-2 | accepted | The server has a forced close, called at the drain deadline before the cleanup. Bun's stop(true) after stop() was measured to cut the connection, and a test asserts it. |
| comment-analyzer-1 | accepted | The tests moved above the section comment. |
| comment-analyzer-2 | accepted | Comment reworded. |
| comment-analyzer-3 | accepted | The comment gives both reasons again. |
| architecture-tech-lead-1 | accepted | The boot wait returns ready, timed-out or pod-stopping, matched exhaustively, and an aborted boot is logged as what it is. |
| architecture-tech-lead-2 | accepted | Admission refuses first, so no credential is minted. The check after the credential await stays. |
| architecture-tech-lead-3 | accepted | The server has a forced close, called at the drain deadline before the cleanup. Bun's stop(true) after stop() was measured to cut the connection, and a test asserts it. |
| architecture-tech-lead-4 | accepted | One shared lifecycle fake replaces the seven literals. Type-checking the host's tests is separate work: a temporary config reports several hundred older errors. |
| code-simplifier-1 | accepted | One helper forgets a worker, used at all four sites. |
| code-simplifier-2 | accepted | The fixture takes overrides and the held spawn uses it. |
| code-simplifier-3 | accepted | The helper uses Promise.withResolvers. |

## Change Gate

Expected exception: the typecheck step is undecided for test files under `packages/host/src/__tests__`. No project config compiles them. A temporary config over them reports no error that this change adds.

## Validation

Type check, lint, docs check, the script tests, the full host suite in two shards, the real image with a waiting caller, and Loom's Change Gate.
