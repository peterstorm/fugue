# PR #214 remediation

Branch `fix/openai-written-schema`. Source review: `run.pr214-r1`, all seven reviewers over the whole branch. No criticals; 20 of 20 advisories are accepted, the rest deferred. Policy: `run.pr214-p1`. No Change Gate exceptions.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | extractReasoning reads each part with a guard, so a malformed one is skipped, in the tool loop too. A test sends such parts. |
| silent-failure-hunter-1 | accepted | extractReasoning reads each part with a guard, so a malformed one is skipped, in the tool loop too. A test sends such parts. |
| pr-test-analyzer-1 | accepted | Both tests assert it. |
| pr-test-analyzer-2 | accepted | Added. |
| pr-test-analyzer-3 | accepted | Added for both methods, and for the signal of the run. |
| pr-test-analyzer-4 | accepted | Added, and the changelog says it. |
| pr-test-analyzer-5 | accepted | Added. |
| type-design-analyzer-1 | accepted | extractReasoning reads each part with a guard, so a malformed one is skipped, in the tool loop too. A test sends such parts. |
| type-design-analyzer-2 | accepted | parseFinalAnswer declares node-crash as its only error; the runtime check is gone. |
| comment-analyzer-1 | accepted | The message names the reason now. |
| comment-analyzer-2 | accepted | Reworded. |
| comment-analyzer-3 | accepted | Reworded. |
| comment-analyzer-4 | accepted | Reworded. |
| comment-analyzer-5 | accepted | Reworded. |
| comment-analyzer-6 | accepted | Reworded. |
| architecture-tech-lead-1 | accepted | extractReasoning reads each part with a guard, so a malformed one is skipped, in the tool loop too. A test sends such parts. |
| architecture-tech-lead-2 | accepted | As type-design-analyzer-2. |
| architecture-tech-lead-3 | accepted | The loop passes no usage when none was reported, with a test. |
| code-simplifier-1 | accepted | No longer exported. |
| code-simplifier-2 | accepted | One constant. |
