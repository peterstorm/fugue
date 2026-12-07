# PR #87 remediation (review round 1)

- Branch: `feat/frontend-delegated-token` (worktree `fugue-frontend-token`)
- Review runs (immutable): `.claude/reviews/review-and-fix-runs/rf-pr87-r1a` (package + host, 31 files) and `rf-pr87-r1b` (docs, example app, kit). The scope was split in two because one run exceeded the engine's size limit.
- Policy publications: `rf-pr87-policy1a`, `rf-pr87-policy1b` (both `standalone-disposition-published`).
- Surviving criticals: none in either slice. Every remediation starts with `defectFamily: {"kind":"not-required"}`.

## Slice A — rf-pr87-r1a (all accepted)

| Finding | Fix |
|---|---|
| code-reviewer-1, pr-test-analyzer-1 | `requirement.ts`: the open block is a union of a named variant (audience GUID with `tenant` and `scope`) and a gap variant (`audience: {kind}` only), so the gap the host actually sends reads as `refused`. The gap property test uses the host's exact shape, and `host-wire.test.ts` parses the host's own bodies. The golden test was red before the fix. |
| silent-failure-hunter-1, code-simplifier-2 | `Session.realmToken` maps a rejecting token source to `{kind:"realm-token-unavailable"}`, which carries no message. Tested. |
| pr-test-analyzer-2 | Client error arms: a user-token fault on reauthorize (no POST), a 404 run status (no token asked), a 202 without the reauthorized run, a 200 that is not the host's answer, a 202 without a run id, and a realm-token rejection. |
| pr-test-analyzer-3 | MSAL: failures at ssoSilent, popup and redirect are reported with their code, the login hint rides popup and redirect, and `native_account_unavailable` is in the needs-user list. |
| type-design-analyzer-1 | `entraScopeOf` is no longer exported from the package. |
| type-design-analyzer-2 | `EpochMs` brand for `until`, parsed as a non-negative integer. A property test refuses fractions and negatives. |
| architecture-tech-lead-1 | `entraUserToken` is exported for bring-your-own adapters. |
| architecture-tech-lead-2, architecture-tech-lead-3 | Golden wire `packages/delegation-client/src/__tests__/fixtures/host-wire.json`. It is generated and enforced by `packages/host/src/__tests__/delegation-client-wire.contract.test.ts` through the real manifest handler and GET /runs/:runId over `composeRunAuthorityWiring`, and parsed by the client's `host-wire.test.ts`. Parity of manifest and awaiting block is asserted there, and the gaps carry no tenant or scope. The matrix test keeps its own oracle on purpose. |
| code-simplifier-1 | `START_RUN`, `READ_RUN`, `REAUTHORIZE_RUN` operation constants. |
| code-simplifier-3 | The no-op `optional:false` peer entries are dropped. |
| code-simplifier-4 | `z.string().toLowerCase().regex(GUID)`. |
| code-simplifier-5 | `audienceAnswerOf(leg, audience)` in `delegation-fixtures.ts`, used by the custody-release and custody-reestablishment matrices. **Deviation:** `hitl/__tests__/reauthorize-run.test.ts` keeps its inline answer. It lives in the typechecked tree, and the host tsconfig excludes `src/__tests__/`. Importing that fixture pulled the excluded tree into the build and broke `typecheck`. |

Support paths (outside the r1a scope): `packages/host/src/__tests__/fixtures/delegation-fixtures.ts`, `packages/host/src/__tests__/delegation-client-wire.contract.test.ts`, `packages/delegation-client/src/__tests__/fixtures/host-wire.json`, `packages/delegation-client/src/__tests__/host-wire.test.ts`, and this plan.

## Slice B — rf-pr87-r1b

| Finding | Disposition | Fix |
|---|---|---|
| code-reviewer-1, silent-failure-hunter-1 | accepted | `src/actions.ts`: `takePending` removes what it reads. `app.ts` takes it before MSAL starts, so a failed load cannot replay it. `performAction` clears it on every answer except `redirecting`, and when the client throws. |
| silent-failure-hunter-2 | accepted | `provision-frontend.sh`: `kc_status` branches on the IdP GET. 200 updates, 404 creates, and any other status fails, naming it. |
| silent-failure-hunter-3 | accepted | `keycloak.logout(...).catch(pageError)`. |
| pr-test-analyzer-1, comment-analyzer-1 | accepted | `frontendConfigFromEnv` names the environment variable (`ENV_VARIABLE_OF`), and `parseFrontendConfig` names the config field. Both are asserted. |
| pr-test-analyzer-2 | accepted | Dot-dot cases, plain and percent-encoded. |
| pr-test-analyzer-3, architecture-tech-lead-2 | accepted | `forwardToHost(req, host, fetch)` in `src/proxy.ts`, tested with a fake fetch: body only on writes, no cookie or origin forwarded, `redirect: "manual"`, status, body and content type passed back, and no other host header returned. Non-API paths get 404 and a dead host gets 502 `host-unreachable`. |
| pr-test-analyzer-4 | accepted | `performAction`, `takePending` and `src/token-path.ts` (`appendStep`, `outcomeOf`) with injected storage, tested. |
| type-design-analyzer-1 | accepted | `Phase` union in `src/verdict.ts`. `runOf` takes an `AgentPhase`. |
| type-design-analyzer-2 | accepted | `Digits = 6 | 7 | 8`. The HOTP counter is a `bigint` (`totpStep`), so a fraction cannot reach it, and an out-of-range one throws a RangeError (tested). |
| comment-analyzer-2 | accepted | The run-frontend.sh header and the README row say the origin comes from frontend.json. |
| architecture-tech-lead-1 | accepted | Pure `verdictOf(observations, {cookies, reauthorizing})` in `src/verdict.ts` with property tests. A failed check prints the criteria it failed. |
| code-simplifier-1 | accepted | `pageError` is defined once. |
| code-simplifier-2 | accepted | The heading locator is bound once. |
| code-simplifier-3 | dismissed | The no-prompt-after-sign-in criterion belongs in the pure verdict. It must not depend on `settle` having thrown. |

Support paths (outside the r1b scope): `examples/delegated-frontend/src/{actions,token-path,verdict}.ts`, `examples/delegated-frontend/src/__tests__/{actions.test,verdict.property.test}.ts`.

## Refuted findings

None. Every finding in both slices was advisory, and no critical reached the Refutation Panel.

# Review round 2

- Review runs (immutable): `rf-pr87-r2a` (package + host, the 15 files round 1 changed there) and `rf-pr87-r2b` (example, kit and the client README, 18 files).
- Policy publications: `rf-pr87-policy2a`, `rf-pr87-policy2b` (both `standalone-disposition-published`). Every advisory was accepted.
- Surviving criticals: none. Remediations start with `defectFamily: {"kind":"not-required"}`.

## Slice A — rf-pr87-r2a

| Finding | Fix |
|---|---|
| code-reviewer-1 | `EndpointWire` refuses a run id that is a dot segment, plain or percent-encoded (`/runs/../delegation` resolves to `/delegation`). The property test adds `.`, `..`, `%2e`, `%2E%2e`, `.%2e`, `%2e.`. A URL round-trip check was rejected because it would also refuse ids that URL percent-encodes, such as a space. |
| type-design-analyzer-1 | `entraUserToken` returns `Result<EntraUserToken, BlankToken>` and refuses an empty or whitespace token (`acquisition-failed`, `blank-token`). The MSAL adapter returns that refusal. `BlankToken` is exported. Tested in the client and MSAL tests. |
| type-design-analyzer-2 | `segmentOf` refuses an empty, `.` or `..` DAG or run id before any token is asked or request sent: new fault `{kind: "id-invalid", which: "dag" \| "run"}`. Tested. |
| architecture-tech-lead-1 | `presentationOf(tenant, audience, scope)` is the one place a presentation is built. Both parse paths use it. |
| architecture-tech-lead-2 | `Session.read(operation, path, realmToken, parse)` does the GET, the 200 check, the refusal mapping and the parse. `delegationFor` and the new `reauthorizationFor` use it. |
| code-simplifier-1 | The broken-field test uses a record of breakers instead of a nested ternary. |
| code-simplifier-2 | `startedOf` uses `START_RUN` directly, and the manifest read has its own `READ_MANIFEST`. |

Support paths (outside the r2a scope): `packages/delegation-client/src/msal.ts` (it returns the blank-token refusal), and this plan.

## Slice B — rf-pr87-r2b

| Finding | Fix |
|---|---|
| code-reviewer-1 | `provision-frontend.sh` builds the create and patch bodies inside one jq call that reads `$ENV.PASSWORD`. No password reaches a command line. |
| silent-failure-hunter-1 | `run-frontend.sh` reads every state field through `field`, which uses `jq -er` and stops naming the file and field. Checked by hand with a missing and a present key. |
| silent-failure-hunter-2 | `forwardToHost` reads the browser's body first (`bodyOf`). An unreadable body answers 400 `request-unreadable`, and the host is never asked. Tested with an erroring stream. |
| pr-test-analyzer-1 | The upstream property adds the base path `/base/`. |
| pr-test-analyzer-2 | `traced` moved into `src/traced.ts` over an injected `TokenPathStore`. Tests check that every step is recorded under its name, that answers and throws (rejected or synchronous) pass through unchanged, and that a failure records its error code. A synchronous MSAL throw is now recorded too. |
| pr-test-analyzer-3 | Tests that PUT carries its body and HEAD carries none. |
| type-design-analyzer-1, architecture-tech-lead-1, code-simplifier-1 | The run observations are typed: `RunSeen` and `ReauthorizationSeen`, and the re-authorization is `not-asked` or `asked` with what was seen. `verdictOf(observed, cookies)` takes no `reauthorizing` flag, since the observation carries it. `publishedOf(block): Published` (with `Presence`) moved into `verdict.ts` and is property-tested. Its nested ternary became early returns. |
| type-design-analyzer-2 | `Show` takes a `PageView` union: only `done` carries a value, and only `failed` an error. |
| comment-analyzer-1, comment-analyzer-2 | The `actions.ts` header and the README row say the action is saved for the whole client call. It therefore survives the redirect fallback or a mid-call unload, and is read once on the next load. |
| architecture-tech-lead-2 | `src/observer.ts` (`createObserver`: `phase`, `enter`, `visited`, `prompted`, `trippedToEntra`, `snapshot`) owns the phase and what was seen, and is property-tested. The module-level mutable arrays and `let phase` are gone. The Playwright page driver (`settle`, `answerPage`, `STEPS`) stays covered by the live run. Faking the locator API would be the mock-heavy test the architecture rule warns against. |
| code-simplifier-2 | `resultOf` and `tokenPathOf`. |
| code-simplifier-3 | `readState(name, schema)`. |
| code-simplifier-4 | `PHASES` and `AGENT_PHASES` are exported const arrays, and `Phase` and `AgentPhase` derive from them. The test imports them. |
| code-simplifier-5 | `src/message.ts` `messageOf`, used by `actions.ts`, `app.ts`, `proxy.ts` and `verify-frontend.ts`. |

Support paths (outside the r2b scope): `examples/delegated-frontend/src/{message,observer,traced}.ts`.

## Validation (round 2)

- `bun run typecheck`, `bun run lint` (full tier, no violations), `bun run check:docs`, `bun run check:identity-docs`
- `bun run test`: every workspace passes (delegation-client 53, delegated-frontend 40)
- Live re-check after the app change: `verify-frontend.ts` with cookies allowed, cookies blocked, and `REAUTHORIZE=1`

## Validation

- `bun run typecheck` (all workspaces + scripts)
- `bun run lint` (Loom full tier)
- `bun run check:docs`, `bun run check:identity-docs`
- `bun run test` (all workspaces)
- delegation-client: `bun test` (50); delegated-frontend: `bun test` (33); host: `bun test custody-release custody-reestablishment reauthorize-run delegation-client-wire delegated-audience` (138)
- Live re-check after the app refactor: `verify-frontend.ts` with cookies allowed, blocked, and `REAUTHORIZE=1`

# Review round 3

- Review run (immutable): `rf-pr87-r3`, over the 23 files round 2 changed. It ran as one run, and its silent-failure-hunter was issued twice by the engine.
- Policy publication: `rf-pr87-policy3` (`standalone-disposition-published`). All 17 advisories were accepted.
- Surviving criticals: none. The remediation starts with `defectFamily: {"kind":"not-required"}`.

| Finding | Fix |
|---|---|
| code-reviewer-1, type-design-analyzer-1, architecture-tech-lead-2, code-simplifier-1 | A new `src/path-segment.ts` owns the segment rule. `parseSegment` accepts only RFC 3986 path characters and percent escapes, and never a dot segment, plain or percent-encoded. `segmentOf` encodes an id and parses it, so a lone surrogate is refused too. The client builds its paths with `segmentOf`. `EndpointWire` requires the id to be one parsed segment, which refuses the backslash escape (`/runs/..\admin/delegation`). Property tests: any id round-trips as one segment a URL keeps as written; anything accepted is kept as written; an endpoint read as open resolves to itself on the host's origin. |
| silent-failure-hunter-1 | `traced` records best-effort. A store that throws is reported with `console.warn`, and it never changes MSAL's answer or throw. Tested with a throwing store. |
| silent-failure-hunter-2 | `provision-frontend.sh` reads the mapper list into a variable, so a failed GET stops the script. Checked by hand. |
| pr-test-analyzer-1 | The manifest GET and the run-status GET are asserted to carry the realm bearer. |
| pr-test-analyzer-2 | `src/load.ts` `loadPage` runs the load sequence over injected steps. Tested: not signed in, nothing else runs; the pending action is taken before the start, which may fail; it is performed once, otherwise the page is ready. |
| type-design-analyzer-2 | `settle` returns the state it was given as a literal type. `RunSeen.state` is `done \| failed`. `ReauthorizationSeen` is a union where only `done` carries `finalStatus`. |
| architecture-tech-lead-1 | The live check reads the parked run with the package's own `reauthorizationOf`, through `parkedOf`. `publishedOf` and `Presence` are deleted, so there is one parser of the block. |
| comment-analyzer-1…5 | Proxy header (the redirect's status and body come back, not its Location); MSAL step 2 (also after a cached attempt needed the user); the client test header split by operation; the observer header; the README's `delegatedHeader` kinds. |
| code-simplifier-2 | `driveReauthorization`. |
| code-simplifier-3 | `byPhase` builds both per-phase summaries from one phase list. |

ADR-0110 states the one-segment endpoint rule.

Support paths (outside the r3 scope): `packages/delegation-client/src/path-segment.ts`, `packages/delegation-client/src/__tests__/path-segment.property.test.ts`, `examples/delegated-frontend/src/load.ts`, `examples/delegated-frontend/src/__tests__/load.test.ts`, the ADR-0110 file, and this plan.

Validation: typecheck, lint (no violations), check:docs, check:identity-docs, and `bun run test` (delegation-client 57, delegated-frontend 43) all pass. Live re-check after the app change: cookies allowed, cookies blocked, and `REAUTHORIZE=1`.
