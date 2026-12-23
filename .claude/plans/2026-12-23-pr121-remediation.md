# PR #121 remediation, round 1

- **Branch:** `feat/reviewer-sign-in`; scope: every file of the PR.
- **Review run:** `.claude/reviews/review-and-fix-runs/review-pr121-r1`: 2 surviving criticals, 33 advisories, 0 refuted criticals.
- **Policy publication:** locator `.claude/reviews/review-and-fix-runs/policy-pr121-r1`, runId `policy-pr121-r1`, dispositionDigest `9b763523edf91e64a8c89b732e9298ef88992e83f4dd8c91d4d4ac7ed1788366`.

## Criticals (DECLARED)

`code-reviewer-1` and `architecture-tech-lead-1` are one defect, both `repaired` in `group.page-needs-one-tenant`.

- **Root cause:** the multi-tenant supervisor served the review page, but it finds a request's tenant from a team token and resolves a signed-in user to none, so every request of the page was answered 404.
- **Invariant:** the review page is offered only by a host that routes the reviewer's own token to the run.
- **Repair:** the supervisor no longer serves the page, and `parseSupervisorConfig` refuses `REVIEW_PAGE_CLIENT_ID` at boot. A tenant's worker refuses it too, so no card can link to a page that is not there. ADR-0124 and the docs say so.
- **Not done here:** routing signed-in users through the supervisor. It would open every route to them and needs its own decision.
- **Siblings:** none.
- **Check:** `project:host-test`.
- **Historical RED:** on the reviewed code, the supervisor accepts the setting (`supervisor/review-page-refused.test.ts`, `config-checks.test.ts`).

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-2 | accepted | Sound: a renewal the realm does not answer now keeps the session and the typed reason, says nothing was sent, and can be tried again. Only a refusal ends the session. Tested. |
| silent-failure-hunter-1 | accepted | Sound: a renewal the realm does not answer now keeps the session and the typed reason, says nothing was sent, and can be tried again. Only a refusal ends the session. Tested. |
| silent-failure-hunter-2 | accepted | Sound: the stop text now carries the realm's error code, or says the page may not be allowed. The browser logs the network or CORS fault itself. |
| silent-failure-hunter-3 | accepted | Sound: the bundler's own diagnostics are in the boot error. Tested with a real failed build. |
| silent-failure-hunter-4 | accepted | Sound: the script names the missing prerequisite. |
| pr-test-analyzer-1 | accepted | Sound: the review page is in the check-order test of parseHostConfig. |
| pr-test-analyzer-2 | accepted | Sound: a boot test covers the served page and the link the notifier gets. The supervisor no longer takes the page. |
| pr-test-analyzer-3 | accepted | Sound: tested through createBotFrameworkNotifier. |
| pr-test-analyzer-4 | accepted | Sound: tested, unreachable and then duplicate. |
| pr-test-analyzer-5 | accepted | Sound: the reason rule is now the pure rejectionOf, tested on blank and padded input. The rest of the DOM binding stays with the live check. |
| pr-test-analyzer-6 | accepted | Sound: the whole header record is asserted. |
| type-design-analyzer-1 | accepted | Sound: a renewal the realm does not answer now keeps the session and the typed reason, says nothing was sent, and can be tried again. Only a refusal ends the session. Tested. |
| type-design-analyzer-2 | accepted | Sound: an address with a query or fragment is refused at boot. |
| type-design-analyzer-3 | accepted | Sound: ShownReview keeps the run id and a decision goes to that run. Tested. |
| type-design-analyzer-4 | accepted | Sound: the reason is a parsed, non-blank type. |
| type-design-analyzer-5 | accepted | Sound: a test now feeds the real routes' answers to the page's parsers and the page's decision body back to the route, so a field renamed on one side fails. |
| comment-analyzer-1 | accepted | Sound: the synthetic 401 is gone and the doc says nothing is sent. |
| comment-analyzer-2 | accepted | Sound: wording corrected. |
| comment-analyzer-3 | accepted | Sound: wording corrected. |
| comment-analyzer-4 | accepted | Sound: wording corrected. |
| comment-analyzer-5 | accepted | Sound: wording corrected. |
| comment-analyzer-6 | accepted | Sound: wording corrected. |
| comment-analyzer-7 | accepted | Sound: wording corrected. |
| architecture-tech-lead-2 | accepted | Sound: a renewal the realm does not answer now keeps the session and the typed reason, says nothing was sent, and can be tried again. Only a refusal ends the session. Tested. |
| architecture-tech-lead-3 | accepted | Sound: a test now feeds the real routes' answers to the page's parsers and the page's decision body back to the route, so a field renamed on one side fails. |
| architecture-tech-lead-4 | deferred | HostConfig is one flat record named after the environment, and every cross-field rule in it is a check beside the fields. Folding these three into one parsed value would make one setting unlike all others; it belongs in a change to how HostConfig is parsed as a whole. |
| code-simplifier-1 | accepted | Sound: the screen takes the narrowed state. |
| code-simplifier-2 | accepted | Sound: one record holds each step's label and action. |
| code-simplifier-3 | accepted | Sound: typedReasonOf is used by both. |
| code-simplifier-4 | accepted | Sound: the body is narrowed once. |
| code-simplifier-5 | accepted | Sound: one optional link. |
| code-simplifier-6 | accepted | Sound: RouterDeps extends ServedReviewPage; SupervisorDeps no longer has a page. |
| code-simplifier-7 | accepted | Sound: renamed. |

## Validation

Lint, typecheck, docs checks, all package and script tests, the Change Gate, and `examples/hitl-smoke/run-review-page.sh` against Keycloak and Chrome.

## Change Gate exceptions

- **typecheck (undecided):** the host's tsconfig leaves out `src/__tests__`, so no project compiles those four test files. They run under `bun test`. Both of the package's own typechecks pass.
- **mutation (one survivor):** the Reject button's click handler in `review-page/main.ts` is browser code, and the unit tests have no DOM. The live check runs it: with the mutant planted, `run-review-page.sh` fails at "a rejection needs a reason". CI does not run that check.
