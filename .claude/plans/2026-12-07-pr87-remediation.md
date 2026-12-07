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

## Validation

- `bun run typecheck` (all workspaces + scripts)
- `bun run lint` (Loom full tier)
- `bun run check:docs`, `bun run check:identity-docs`
- `bun run test` (all workspaces)
- delegation-client: `bun test` (50); delegated-frontend: `bun test` (33); host: `bun test custody-release custody-reestablishment reauthorize-run delegation-client-wire delegated-audience` (138)
- Live re-check after the app refactor: `verify-frontend.ts` with cookies allowed, blocked, and `REAUTHORIZE=1`
