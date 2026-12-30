# PR #205 remediation

Branch `fix/parked-run-stays-parked`. Source review: `run.pr205-r1`, all seven reviewers over the whole branch. No criticals. All 9 advisories are accepted.

| Finding | What was done |
|---|---|
| code-reviewer-1 | The worker asks runHasWork, so the rule has one home. A transient store failure is returned for the queue to retry and leaves the run parked; only an unreadable stored decision runs the gate, which reports it. Both are tested. |
| silent-failure-hunter-1 | The worker asks runHasWork, so the rule has one home. A transient store failure is returned for the queue to retry and leaves the run parked; only an unreadable stored decision runs the gate, which reports it. Both are tested. |
| pr-test-analyzer-1 | Added: a slice that stopped after asking parks again without asking twice. |
| comment-analyzer-1 | Both comments now say an approval naming no gate. |
| comment-analyzer-2 | Both comments now say an approval naming no gate. |
| architecture-tech-lead-1 | The worker asks runHasWork, so the rule has one home. A transient store failure is returned for the queue to retry and leaves the run parked; only an unreadable stored decision runs the gate, which reports it. Both are tested. |
| architecture-tech-lead-2 | The worker asks runHasWork, so the rule has one home. A transient store failure is returned for the queue to retry and leaves the run parked; only an unreadable stored decision runs the gate, which reports it. Both are tested. |
| code-simplifier-1 | The worker asks runHasWork, so the rule has one home. A transient store failure is returned for the queue to retry and leaves the run parked; only an unreadable stored decision runs the gate, which reports it. Both are tested. |
| code-simplifier-2 | The test uses setup() and replaces getDecision. |
