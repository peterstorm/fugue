# Review of runs that continue past a changed schema

Source review: `run.sn-r1`. 4 criticals, all upheld by the verifiers and repaired. 22 of 22 advisories are accepted, the rest deferred. Policy: `run.sn-p1`. No Change Gate exceptions.

- code-reviewer-1, silent-failure-hunter-1, type-design-analyzer-1, architecture-tech-lead-1: A node counted as holding an outdated output because its wave was over, also when its branch was not taken and it stored nothing. Only a stored output can be outdated, so a reroute is refused only for a value that exists.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-2 | accepted | A re-run node checks its input as always, so a stored request that no longer fits fails loudly. The authoring guide and ADR-0143 now say so. |
| silent-failure-hunter-2 | accepted | Each outdated output carries the hash of the schema it was written under, so a rollback makes it current again. Tested. |
| pr-test-analyzer-1 | accepted | Test: a reroute that reads no old output passes. The broken version now fails a test. |
| pr-test-analyzer-2 | accepted | Same test: the stored mark is still there after that reroute, and a later one that reads the output is refused. |
| pr-test-analyzer-3 | accepted | Test over two deploys. |
| pr-test-analyzer-4 | accepted | Test: a settled map node's child schema and childOutputSchema still refuse. |
| pr-test-analyzer-5 | accepted | Test for the branch not taken; the generated DAGs have branches too. |
| type-design-analyzer-2 | accepted | SettledNodes is one map from node to over or read, so read without over cannot be written. |
| type-design-analyzer-3 | accepted | The comment says absent or empty. |
| comment-analyzer-1 | accepted | Guide and message say that the run fails for good; the message says to start a new run. |
| comment-analyzer-2 | accepted | The advice that named only the first node is gone. |
| comment-analyzer-3 | accepted | Comment rewritten. |
| comment-analyzer-4 | accepted | Comment corrected. |
| comment-analyzer-5 | accepted | Stated at the type and in CONTEXT.md. |
| comment-analyzer-6 | accepted | The state is called over: the node ran, or its branch was not taken. |
| comment-analyzer-7 | accepted | Comment rewritten as suggested. |
| comment-analyzer-8 | accepted | Comment rewritten. |
| architecture-tech-lead-2 | accepted | Same repair as code-reviewer-2: the limit is stated in the guide and the ADR. |
| architecture-tech-lead-3 | accepted | The rule is one pure function, outdatedOutputsAfter, beside settledNodesOf and tested without a job. |
| code-simplifier-1 | accepted | The nodes that are over are the first waves, flattened. |
| code-simplifier-2 | accepted | The fixture has one gate setting. |
| code-simplifier-3 | accepted | The predicate test uses park; the DAG with a branch is a Shape like the others. |
