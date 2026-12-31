# Remediation: a review gate with its own deadline

Source review: `run.rd-r1`. 0 criticals, all upheld by the verifiers and repaired. 11 of 11 advisories are accepted, the rest deferred. Policy: `run.rd-p1`. No Change Gate exceptions.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The card now spells the fraction, so it states the deadline that is enforced. |
| silent-failure-hunter-1 | accepted | DAG validation refuses an invalid deadline and names the node, before any run. |
| pr-test-analyzer-1 | accepted | Test with three gates: two deadlines and one without. |
| pr-test-analyzer-2 | accepted | Manifest test: adding, moving or removing a deadline is no change. |
| type-design-analyzer-1 | accepted | Same fix: asReviewWindowMs is applied where every DAG definition is parsed. |
| comment-analyzer-1 | accepted | Comment names the host's longest review. |
| comment-analyzer-2 | accepted | README, deployment and Teams guide say what retention follows. |
| comment-analyzer-3 | accepted | Glossary entry shows decideWithinMs. |
| architecture-tech-lead-1 | accepted | Same fix: parsed once at the seam every DAG crosses. |
| architecture-tech-lead-2 | accepted | The host limit is called hostWindow everywhere, including the supervisor. |
| code-simplifier-1 | accepted | Renamed with the rest. |
