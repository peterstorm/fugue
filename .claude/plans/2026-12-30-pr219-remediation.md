# PR #219 remediation

Branch `feat/open-reviews`. Source review: `run.pr219-r1`, all seven reviewers over the whole branch. No criticals; 15 of 16 advisories are accepted, the rest deferred. Policy: `run.pr219-p1`. Change Gate exceptions: `mutation`: Three findings are left, all in the request helper of examples/hitl-smoke/smoke-host.ts. It moved there unchanged. No unit test runs that script: verify-own-app.ts and verify-telegram.ts do, against a real host, and both passed after the change.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The ADR now states the real cost: two reads for each unfinished run, three more for one that waits for the caller. |
| code-reviewer-2 | accepted | The guide says that this request decided nothing, and to ask for the run's status. |
| silent-failure-hunter-1 | accepted | Same rewrite of the 409 paragraph. |
| silent-failure-hunter-2 | accepted | Step 4 names awaiting-reauthorization and links what to send. |
| silent-failure-hunter-3 | accepted | The guide and the ADR say how an app tells: the run's status cannot be read either. A count is not answered, as it would tell a team about runs whose owner is unknown. |
| pr-test-analyzer-1 | accepted | A test fails each of the four reads in turn. |
| pr-test-analyzer-2 | accepted | The generator now also draws the closing instant and its neighbours. |
| pr-test-analyzer-3 | accepted | service.test.ts lists a parked run, and lists nothing once it is decided. |
| type-design-analyzer-1 | deferred | No path skips the check, and Telegram follows the same pattern. One union for every transport setting changes the parsed config of all of them, not only this one. |
| type-design-analyzer-2 | accepted | The parameter has the record's own type. |
| comment-analyzer-1 | accepted | Same rewrite of the 409 paragraph. |
| comment-analyzer-2 | accepted | The ADR says what the list adds to the status. |
| architecture-tech-lead-1 | accepted | The record is read again after the opening, by the rule readReview uses, now shared. The decision and opening checks stay with their reads: each is one null check that saves the next read. |
| architecture-tech-lead-2 | accepted | The ADR now states the real cost. One call that returns the parsed records would change the run store port for every caller; not needed at this size. |
| code-simplifier-1 | accepted | One request helper in smoke-host.ts. |
| code-simplifier-2 | accepted | No longer exported. |
