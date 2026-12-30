# PR #213 remediation

Branch `fix/model-prices`. Source review: `run.pr213-r1`, all seven reviewers over the whole branch. No criticals; 19 of 23 advisories are accepted, the rest deferred. Policy: `run.pr213-p1`. Change Gate exceptions: `fix-proof`: The first commit of the branch already corrected the prices. The tests of this round pin prices and behaviour that were right, so they pass without it; the source changes are comments and names.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The comment prices one call and says to add costs, not usage. |
| code-reviewer-2 | accepted | ADR-0081 and ADR-0082 have an amendment note. |
| code-reviewer-3 | deferred | Checked against the models page: Sonnet 4.5 is retired from the Claude API and only served on Amazon Bedrock, which has its own ids and prices. No call can be made with it. |
| silent-failure-hunter-1 | accepted | Documented as an upper bound in docs/features.md and at ratesOf. |
| pr-test-analyzer-1 | accepted | Every entry is pinned, and a test fails for an entry that is not. |
| pr-test-analyzer-2 | accepted | Added for both TTLs. |
| pr-test-analyzer-3 | accepted | Every entry and its tier is checked. |
| type-design-analyzer-1 | deferred | Only costBreakdownUsd reads rates, and it picks the tier. Nesting the standard rates would break every reader of PRICE_TABLE for a mistake that nobody makes today. |
| type-design-analyzer-2 | accepted | The tests now pin every price and assert that a longer prompt is never cheaper and a cached token never dearer, so a swapped or wrong number fails. |
| type-design-analyzer-3 | deferred | The cost of such a loop is documented as an upper bound, in the source and in docs/features.md. An exact price needs the largest prompt of a loop in TokenUsage, a type that the host stores and many modules build; it is its own change, and no DAG uses a tiered model yet. |
| comment-analyzer-1 | accepted | Says: a Claude model that is served. |
| comment-analyzer-2 | accepted | Names Claude; the retired model makes no new calls. |
| comment-analyzer-3 | accepted | Qualified. |
| comment-analyzer-4 | accepted | Qualified. |
| comment-analyzer-5 | accepted | Qualified. |
| comment-analyzer-6 | accepted | Says input cost at a 0.1x read. |
| comment-analyzer-7 | accepted | Reworded. |
| comment-analyzer-8 | accepted | The example has a date now. |
| architecture-tech-lead-1 | deferred | The cost of such a loop is documented as an upper bound, in the source and in docs/features.md. An exact price needs the largest prompt of a loop in TokenUsage, a type that the host stores and many modules build; it is its own change, and no DAG uses a tiered model yet. |
| architecture-tech-lead-2 | accepted | A property test asserts that a summed usage never costs less than its parts, for every model. |
| code-simplifier-1 | accepted | Renamed to billed. |
| code-simplifier-2 | accepted | One constant. |
| code-simplifier-3 | accepted | The check goes over every entry of the table, so it cannot pass on a missing one. |
