# Step-up: the Conditional Access claims challenge (issue #80 item 5, ADR-0111)

Branch `feat/step-up-claims-challenge`. Decision and verification: ADR-0111.

## Review round 1 (standalone review `rf-step-up-r1`, 7 reviewers, 0 critical)

The engine run ended `terminal-blocked`: the pr-test-analyzer retry read none of the frozen diff pages. Every reviewer's report was in hand, so they were adjudicated by hand.

| # | Finding (reviewer) | Disposition |
|---|---|---|
| 1 | A `claims` value the parser refuses is dropped invisibly (silent-failure-hunter) | fixed: logged `entra-token-claims-refused` with the grant, status and length, never the text |
| 2 | One unreadable `claims` makes the whole open block unreadable in the client (silent-failure-hunter) | fixed: `.catch(undefined)`, so the run re-authorizes without a challenge |
| 3 | `claims` presented beside a gap audience (type-design-analyzer) | fixed: only on the named-audience branch of `presentedAudience`; tested |
| 4 | The client's parser copy is pinned to the framework's by one golden string (type-design, architecture, pr-test) | fixed: a 410-case agreement corpus written by the host from the framework, read by the client. A cross-package import is forbidden by the lint boundary, so the corpus is the meeting point; a mutation check confirmed the suite fails on drift |
| 5 | Three hand-written "string, parse, issue, NEVER" transforms (architecture, code-simplifier) | fixed: `claimsChallengeSchema` exported by the framework |
| 6 | The "no own `claims: undefined`" spread written at five host sites (architecture, code-simplifier) | fixed: `claimsField` exported by the framework; the browser package keeps its local spread (no framework runtime) |
| 7 | `refusalOf` plus a typed alias export (code-simplifier) | dismissed: the typed `const` binds the export to its contract signature (`RunAuthorityRefusalOfFn`), the codebase's convention for contract-bound exports |
| 8 | `const CHALLENGE = CA_CLAIMS` alias (code-simplifier) | fixed |
| 9 | Casts of `claimsChallengeOf(...) as ClaimsChallenge` in client tests (code-simplifier) | fixed: a throwing test fixture |
| 10 | The sync run's 401 `details.cause.claims` untested (pr-test-analyzer) | fixed: `run-dag-authority.test.ts` |
| 11 | The client README's list lost its lead-in (comment-analyzer) | fixed |
| 12 | CONTEXT and ADR omit the sync run's 401 path (comment-analyzer) | fixed |
