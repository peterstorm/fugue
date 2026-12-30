# PR #207 remediation

Branch `fix/review-names-its-opening`. Source review: `run.pr207-r1`, all seven reviewers over the whole branch. No criticals. All 14 advisories are accepted.

| Finding | What was done |
|---|---|
| code-reviewer-1 | A gate without an opening is read again from the start; only an unchanged status makes it closed. A test covers a gate consumed since the status was read. |
| code-reviewer-2 | The page says that this review is over and that a new one may be waiting. |
| silent-failure-hunter-1 | The page says that this review is over and that a new one may be waiting. |
| silent-failure-hunter-2 | The 409 of a suspended run says the review is no longer open and where to read the new one. |
| silent-failure-hunter-3 | The corrupt-marker error names the run and the node. |
| type-design-analyzer-1 | The port comment says when the opening is null, and that a decided gate keeps it until it is consumed. |
| comment-analyzer-1 | The port comment says when the opening is null, and that a decided gate keeps it until it is consumed. |
| comment-analyzer-2 | The comment names a Teams card posted before ADR-0139. |
| comment-analyzer-3 | The ADR bullet speaks of a gate without an opening. |
| comment-analyzer-4 | The route table in the host README describes opening. |
| architecture-tech-lead-1 | The fake is gone: the service tests run over the production store on in-memory Redis. |
| architecture-tech-lead-2 | The route and the page both say that a new review may be waiting. |
| code-simplifier-1 | One marker builder and one parser over the two kinds. |
| code-simplifier-2 | The helper takes openings, without a cast. |
