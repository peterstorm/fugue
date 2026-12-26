# PR #169 remediation

- Branch: `fix/lost-audit-76`. Scope: every file changed against `origin/main` at `e03b44dd`.
- Review run: `pr169-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. One critical defect, reported by three of them and upheld by all three verifiers.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-lost-audit-76/.claude/reviews/review-and-fix-runs/pr169-p1","runId":"pr169-p1","dispositionDigest":"0e8ff854f40d0496b84d6c43211a53c56c6e1f44568a997c944c0a2286f5fca0"}`

## The critical defect

The audit channel counts a write that throws, and the host programs' log never throws: the console drops a line that a full disk or a closed pipe refuses. In production nothing would have been counted. The tests passed because their logs throw.

Surviving criticals: `code-reviewer-1`, `silent-failure-hunter-1` and `architecture-tech-lead-1`, one defect, all repaired.

Declared Repair Group `group.audit-log-throws`:

- Root cause: the log the programs handed to the audit channel drops a failed write without throwing.
- Invariant: in every program, an audit write the stream refuses throws, and is counted and announced.
- Siblings: `main.ts`, `worker-main.ts` and `main-supervisor.ts` all built the channel over that log. All three are repaired.
- Check: `project:host-test`.
- Historical RED: with the repair taken out of `main.ts` or `worker-main.ts`, "counts and announces an audit record its full stdout refuses" fails for that program.

## The fix

- The three programs write audit records with a log of their own. It writes to the stream directly and throws when a write fails or a record cannot be put into JSON. The ordinary log is unchanged.
- `main.ts` and `worker-main.ts` are run as processes with a stdout that refuses every write. Both must count the lost record on `/health` and announce it on stderr. Taking the new log out of either fails its test.
- The run service requires its audit log, so nothing falls back to the ordinary one.
- The supervisor's sinks are composed in one tested function.
- `/health` derives its status from the host's phase and the count in one place.

## Advisories

| silent-failure-hunter-2 | accepted | HitlRunServiceDeps.audit becomes required and the fallback to the plain logger goes. |
| silent-failure-hunter-3 | accepted | Every attempt prints its own figures. |
| pr-test-analyzer-1 | accepted | The supervisor's sinks are composed in one exported function, tested over a log that throws. |
| pr-test-analyzer-2 | accepted | A degraded host with no failed audit write is tested. |
| type-design-analyzer-1 | dismissed | The optional parameters are gone. A brand would add a second type for one production composition, whose two wirings are each held by lost-audit-boot.test.ts: replacing either with the plain logger fails it. |
| type-design-analyzer-2 | accepted | healthResponse derives the status from the host's phase and the count. |
| comment-analyzer-1 | accepted | The ADR and the module header say that the line carries the record's message, and what the tenant audit's message holds. |
| comment-analyzer-2 | accepted | The ADR, the deployment guide and the changelog say that the supervisor's /health never shows a refused audit write. |
| comment-analyzer-3 | accepted | True once HitlRunServiceDeps.audit is required. |
| comment-analyzer-4 | accepted | The README names a lost Redis as well. |
| comment-analyzer-5 | accepted | The header says that both mistakes show as a death by signal. |
| comment-analyzer-6 | accepted | The sentence now says what a retry can let through. |
| comment-analyzer-7 | accepted | auditLogger is now HostDeps' own audit log, so it carries audit records only. |
| architecture-tech-lead-2 | accepted | The required parameter is accepted. The brand is dismissed, as in type-design-analyzer-1. |
| architecture-tech-lead-3 | dismissed | The count is of refused writes, by decision and by name. A broker record whose first write failed is worth an alert even when the second, on another stream, succeeds. |
| architecture-tech-lead-4 | dismissed | A stream failure is reported on the ordinary log, which did not fail. Both reports carry the one shared event constant. |
| code-simplifier-1 | accepted | Same as silent-failure-hunter-2. |
| code-simplifier-2 | accepted | Polling alone waits for a line. |