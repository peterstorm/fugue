# PR #161 remediation

- Branch: `refactor/seams-75`. Scope: every file changed against `origin/main` at `f8f8ac91`.
- Review run: `pr161-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. No criticals.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-seams-75/.claude/reviews/review-and-fix-runs/pr161-p1","runId":"pr161-p1","dispositionDigest":"820d59420c817f221faccadd9ddf77039d487d081951c2b883d31b3cd39736dd"}`

## The fix

- `outcomeOf` in `hitl/decision.ts` is the pure mapping from a decision to its gate's outcome; the job's `deliver` stores the decision and returns it. The approver and action matrix is tested there on plain values.
- The `deliver` comment says what holds: the service's hook takes its outcome from the job, and an undelivered decision fails the checkpoint.
- Two concurrent marks of one version are tested on the in-memory store.
- Comments left from when the context carried the authority are corrected; ADR 0104's title and list of port locations match its decision.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | The commit's doc claims nothing interleaves; a concurrent case is what would catch an await added between the compare and the writes. |
| type-design-analyzer-1 | dismissed | The two fields are named record and custody, each store pairs them once beside the key it writes, and both stores' tests assert the bytes under each key. Two brands and their minters would cost more than the swap they prevent. |
| type-design-analyzer-2 | accepted | The comment claims more than the types enforce. Reword it: the service's hook takes its outcome here, and an undelivered decision fails the checkpoint. |
| comment-analyzer-1 | accepted | The factory takes no authority any more. |
| comment-analyzer-2 | accepted | The context is built inside the bracket, not under the authority. |
| comment-analyzer-3 | accepted | Same defect as type-design-analyzer-2. |
| comment-analyzer-4 | accepted | The title contradicts the amended decision. Retitle it; the file name stays, so links keep working. |
| comment-analyzer-5 | accepted | The list should name the contract files the decision names. |
| architecture-tech-lead-1 | accepted | A pure projection of the decision belongs beside approvalRecordOf, tested on plain values. |
| architecture-tech-lead-2 | accepted | Same defect as type-design-analyzer-2. |
| code-simplifier-1 | accepted | Left behind when the constant was removed. |
| code-simplifier-2 | accepted | The context no longer carries the authority. |
| code-simplifier-3 | accepted | Same defect as comment-analyzer-1. |
| code-simplifier-4 | accepted | The type exists; name it. |
| code-simplifier-5 | accepted | The helper asserts it already. |

## Validation

Type checks (host with tests), lint, doc links, the full host suite and Loom's Change Gate. The framework is untouched.
