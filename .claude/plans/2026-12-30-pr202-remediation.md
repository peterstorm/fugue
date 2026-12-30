# PR #202 remediation

Branch `fix/undecided-review-expires`. Source review: `run.pr202-r1`, all seven reviewers over the whole branch. No criticals. Of the 21 advisories, 15 are accepted and 6 dismissed.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The reply is now "This review is no longer open.", true whether somebody decided or the host is closing it. A test covers the interval. |
| code-reviewer-2 | accepted | The stub names close. |
| silent-failure-hunter-1 | accepted | As code-reviewer-1. |
| pr-test-analyzer-1 | accepted | One retention value now goes to the stores and to the executor in composeHitlRunService, so spend cannot get another TTL than the keys the acceptance test checks. |
| pr-test-analyzer-2 | accepted | A test fails the marker delete and the decision read in turn, and closes again after recovery. |
| pr-test-analyzer-3 | accepted | As code-reviewer-1. |
| pr-test-analyzer-4 | accepted | The late-decision test also decides after the window passed and before the host closed the gate. |
| type-design-analyzer-1 | dismissed | Not stored. The setting then applies at once to runs already waiting, which is what an operator lowering it for a retention limit needs, and records of older hosts carry no deadline, so the computed one would have to stay beside a stored one. The ADR and the changelog now say what a changed setting does to waiting runs. |
| type-design-analyzer-2 | dismissed | No brand: every store fixture would mint one, for four production call sites. The acceptance test fails if any key of a waiting run gets the shorter TTL. |
| type-design-analyzer-3 | accepted | The machine admits suspended to failed only for review-expired; a property test covers it. |
| comment-analyzer-1 | accepted | Comment and reply corrected. |
| comment-analyzer-2 | accepted | The comment and the ADR name what gets the TTL, and that custody keeps its own. |
| comment-analyzer-3 | accepted | The ADR and the changelog are qualified. |
| architecture-tech-lead-1 | dismissed | As type-design-analyzer-1. |
| architecture-tech-lead-2 | accepted | As code-reviewer-1. |
| architecture-tech-lead-3 | dismissed | As type-design-analyzer-2; the run composition computes the value once. |
| architecture-tech-lead-4 | dismissed | The one setting is both the window in which a durable run is established and the window of its reviews, as the comment on the field says. Naming it after the second would be wrong in start-run. |
| architecture-tech-lead-5 | accepted | Showing the closed card moved to run-notices, driven by the settled record, after the team notice. A test pins the order. |
| code-simplifier-1 | accepted | As code-reviewer-2. |
| code-simplifier-2 | accepted | The duplicate row is gone. |
| code-simplifier-3 | dismissed | As architecture-tech-lead-4. |
