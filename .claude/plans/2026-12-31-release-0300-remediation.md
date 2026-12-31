# Remediation: release 0.30.0

Source review: `run.r30-r1`. 0 criticals, all upheld by the verifiers and repaired. 5 of 5 advisories are accepted, the rest deferred. Policy: `run.r30-p1`. No Change Gate exceptions.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | 0.20.0 is tested against 0.30.0 in both directions and back in the row. |
| silent-failure-hunter-1 | accepted | Same fix: 0.20.0 tested and back in the row. |
| comment-analyzer-1 | accepted | Same fix: 0.20.0 tested and back in the row. |
| comment-analyzer-2 | accepted | The guide says that a run an older host stops at a gate has no deadline of its own. |
| architecture-tech-lead-1 | accepted | Same fix: 0.20.0 tested and back in the row. |
