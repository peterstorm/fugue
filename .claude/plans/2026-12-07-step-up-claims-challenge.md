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

## Review round 2 (standalone reviews `rf-step-up-r2a` non-host, `rf-step-up-r2b` host; 14 reviewers, 0 critical)

The 410-case agreement corpus is generated data and was left out of the scope; the rest was split in two to fit the engine's read budget.

| # | Finding (reviewer) | Disposition |
|---|---|---|
| 1 | Reauthorize's one-step-up bound untested against a second, different challenge (pr-test) | fixed: [CONTEXT, MFA, REAUTHORIZED] ends host-refused after 2 posts |
| 2 | Step-up discriminators (error, refusal kind, reason) untested (pr-test) | fixed: a table, one discriminator changed per row |
| 3 | Expiry dropping the claims untested (pr-test) | fixed: `reauthorize-run.test.ts` |
| 4 | The step-up decision split across `stepUpOf`, `steppedUp` and the shell (architecture) | fixed: one pure `nextPresentation`, property-tested; `stepUpOf`/`steppedUp` left the public API |
| 5 | Two copies of the reason-to-need match (architecture, code-simplifier) | fixed: one exported `reauthorizationNeedOf` in `acquisition-fault.ts` |
| 6 | `runs.ts` passing the whole status for one field (code-simplifier) | fixed: the claims are computed once and passed down |
| 7 | The client brand is string-keyed (type-design) | fixed: module-private `unique symbol` |
| 8 | Client claim-name regex inline (code-simplifier) | dismissed: hoisting it makes the client's block token-identical to the framework's, and the linter's duplicate-block rule refuses that; rules outrank taste |
| 9 | The ADR's "no room for a JWT" charset argument is overstated (comment-analyzer) | fixed: it rests on the bounds now |
| 10 | "Consent row" ambiguous in the classifier header (comment-analyzer) | fixed |
| 11 | Bounds written twice (type-design, architecture) | dismissed: ADR-0111's choice (no framework runtime in the browser); the corpus holds them together |
| 12 | Client drops out-of-bounds block claims silently (silent-failure-hunter) | dismissed: reachable only on version skew, which the corpus catches; the host logs every refused value at the source, and a browser library has no log port |
| 13 | `claims?` admits an own `undefined` without `exactOptionalPropertyTypes` (type-design) | dismissed: that flag is a repo-wide change; `claimsField`, the schema and the exact-own-data tests hold the rule |
| 14 | A type forbidding a second step-up (type-design) | dismissed: `postPresented` posts at most twice by structure, and `nextPresentation` refuses the claims already carried |
| 15 | Hard-coded 2048 in client tests (code-simplifier) | dismissed: exporting the constant widens the package's interface; the corpus pins the bound |
| 16 | `refusalOf` alias (code-simplifier, again) | dismissed as in round 1 |

## Review round 3 (standalone review `rf-step-up-r3` over round 2's 18 files; 7 reviewers, 0 critical)

| # | Finding (reviewer) | Disposition |
|---|---|---|
| 1 | The second post's headers untested (pr-test) | fixed: the step-up posts present the first, then the fresh token |
| 2 | `claimsRequestArb` doc says "pass" for "exceed" (comment-analyzer) | fixed |
| 3 | `postPresented` takes seven positional parameters (architecture) | fixed: a `HostPost` record; the non-delegated start posts through the same `post` |
| 4 | `refusalOf` repeats the base literal (code-simplifier) | fixed: the base is built once; the typed contract binding is kept |
| 5 | The `StepUpWire` envelope is a second copy of the host's (architecture) | dismissed: pinned like every other wire field, by the golden file served through the host's real handlers and read through `nextPresentation` |
| 6 | Hoist the claims out of `presentedAudience` (code-simplifier) | dismissed: it would reopen round 1's gap-audience leak |
| 7 | Silent client drop; discriminated presentation type (silent-failure, type-design) | dismissed as in round 2 |

## Distill (apply mode, final pass)

Moves: a comment that repeated `toSettledOutcome`'s doc was removed; `acquisition-fault.ts`'s header was corrected (three projections, not two); a step-up test now uses the shared client builder. Skipped, with reasons: the client's local spreads and parser copy (no framework runtime), `statusFailureOf`'s two arms (key order), `ClaimsReading` (a union is the tighter shape), and two reason constants of different shape. No deepen opportunity surfaced.
