# PR #72 third remediation: agent identity redesign (whole-PR review-and-fix, round 3)

- **Branch:** `feat/agent-identity-redesign` (worktree `fugue-agent-identity`), reviewed at `03bd0d55`.
- **Scope:** the whole PR diff against `main`, minus the `.claude/` plan and spec artifacts (`.claude/linter/` is kept).
  - It was reviewed as 24 explicit `files` slices, because the whole scope exceeds the read-coverage budget.
  - Every in-scope file was reviewed.
- **Review runs (runs root `.claude/reviews/review-and-fix-runs`):** `pr72r3-s01` … `pr72r3-s24`.
  - All 24 reached `done`.
  - Reviewer attempts refused for incomplete read coverage were admitted on their engine-issued attempt 2. These were s01, s04, s19 type-design-analyzer and s22 silent-failure-hunter.
- **Roster per slice:**
  - code-reviewer
  - silent-failure-hunter
  - pr-test-analyzer
  - type-design-analyzer
  - architecture-tech-lead (deepen)
  - code-simplifier (distill)
  - comment-analyzer, on doc slices only

## Engine counts (from `inspect --lineage`)

| | count |
|---|---|
| Findings | 245 |
| Surviving critical | 0 |
| Refuted critical | 0 |
| Advisory | 245 |

There are no surviving criticals, so there is no Declared Repair Group, no Historical RED and no selected check. The remediation uses `defectFamily: {"kind":"not-required"}`.

## Advisory dispositions (DECLARED; published per slice as `pr72r3-<slice>-policy`)

The initial records had 202 accepted, 41 deferred and 2 dismissed. After one correction (below), the final counts are **200 accepted, 43 deferred, 2 dismissed**. Every decision and its reason is in the slice's published disposition record.

### Deferred (43)

- **Frozen contract surfaces (a Contract Revision, the user's call):**
  - s01 silent-failure-hunter-2 and s19 silent-failure-hunter-1: an unopenable custody record still reads `custody-absent`. `ReauthorizationReason` is declared in CT-2. The `custody-unopenable` warn log carries the run id and kid.
  - s01 architecture-tech-lead-2, s18 type-design-analyzer-2/4 and s18 architecture-tech-lead-4: brands that are declared in CT-1/CT-2 but minted elsewhere.
  - s12 architecture-tech-lead-3: `createReauthorizationCommit` input (CT-3).
  - s14 type-design-analyzer-1: `AcquisitionPath` mode vs audit authority (CT-2).
  - s14 type-design-analyzer-3 and s19 type-design-analyzer-3: `CustodyKeyring` active-kid proof (CT-1).
  - s15 architecture-tech-lead-2: typed `decideRedeemStep` successors (CT-3).
  - s18 type-design-analyzer-3 and s18 architecture-tech-lead-2: the `KeycloakLeg` unwired variant (CT-1).
  - s19 architecture-tech-lead-2: the CT-3 `...Fn` signature types.
  - s20 type-design-analyzer-2: the `AdmittedRun<PendingPlan>` narrowing (CT-1).
- **Public `@fuguejs/framework` API or persisted format:**
  - s04 type-design-analyzer-2 (`DagPhase` parked error)
  - s05 type-design-analyzer-1 (`AuthorityChangedCause.changes` ordering)
  - s05 architecture-tech-lead-1 (the default dedup keyer)
  - s05 architecture-tech-lead-2 (`parseJobSeed` error type)
  - s04 architecture-tech-lead-3 (the durable-pause policy into `PauseResolution`)
- **Accepted ADR convention (ADR-0104):** s01 architecture-tech-lead-1 and s19 architecture-tech-lead-3 (the domain/port re-export modules).
- **Multi-module restructurings, for a follow-up deepen pass:**
  - s05 architecture-tech-lead-3/4
  - s06 architecture-tech-lead-2
  - s07 architecture-tech-lead-3 (split `hitl-world.ts`)
  - s08 architecture-tech-lead-1 (split `identity-fakes.ts`)
  - s14 architecture-tech-lead-2
  - s18 architecture-tech-lead-1
  - s20 architecture-tech-lead-2/3 (brand-primitive leaf module, split `run-authority.ts`)
  - s21 architecture-tech-lead-1 (bot tests against the real service)
  - s22 architecture-tech-lead-1/3
  - s23 architecture-tech-lead-1 (split `hitl/service.ts`)
  - s10 pr-test-analyzer-1 and s10 architecture-tech-lead-2: a behavioural entrypoint check needs a subprocess harness. `realProcessSignalPort` itself now has a behavioural test.
  - s11 architecture-tech-lead-1: the typed supervisor exit hook.
- **Tooling and verification decisions:**
  - s01 silent-failure-hunter-1: a metrics port for lost audit records.
  - s03 architecture-tech-lead-3: a doc-to-code drift test.
  - s05 pr-test-analyzer-1: whether the p95 latency SC moves to a separate budget run.

### Dismissed (2)

- s03 code-simplifier-5: `check-identity-docs.ts` requires every status-matrix row's own cells, as in round 2.
- s23 code-simplifier-3: the reviewer concluded the two `answerOf` arms carry the narrowing `approvalResponse` relies on.

### Corrections after implementation (published as `pr72r3-<slice>-policy-r2`)

- s15 type-design-analyzer-1 and s15 architecture-tech-lead-1 → deferred. Dropping `createNodeContextForDag`'s pass-through `RunAuthority` changes several things at once:
  - `NodeContextForDag`
  - the route's `createContext` port
  - the run composition and the HITL executor
  - about 40 test call sites
  - the CT acceptance judgement in `user-run-attribution.acceptance.test.ts` that asserts `direct.authority` is `run.authority`

Two accepted findings were first reported NOT-FIXED because their call sites belonged to other parallel clusters. They were then fixed in a follow-up cluster (C14), so they stay accepted:
- s08 type-design-analyzer-1: `ClockControl.set`/`advance` are now typed `EpochMs`/`DurationMs`.
- s18 silent-failure-hunter-1: the AADSTS code now reaches the broker audit record through `mintFailedRefusalOf`. The node's framework error still has no code, because CT-2 `MintPathFrameworkError` is frozen.

## Implementation clusters (parallel, disjoint file sets)

| Cluster | Slices | Area | Findings |
|---|---|---|---|
| C01 | s01, s02, s05 (1) | INV-1 lint pattern, linter name-group reasons, runbook scope, TK-7 doc | 6 |
| C02 | s03, s04, s05 | framework: production dedup keyer in tests, `waveFailureVerdict`, `updateData` ordinal parsing, JobLike conformance suite, BullMQ genesis ordinal | 17 |
| C03 | s05–s07 | acceptance test files: typed observations, AS-037 per-row outcomes, teardown rows, deadline edges, presenters | 19 |
| C04 | s07 | acceptance support: proxy logs in the sentinel, probe outcomes, typed fan-out notifier, `defineLinearDag` worlds, self-tests | 14 |
| C05 | s08 | `identity-fakes.ts` (typed audit sink, queue delivery errors), boot fixtures | 9 |
| C06 | s09–s11, s20 (1) | matrices, run-route fixtures, contract cases, `fetch-identity-transports.ts` move, supervisor observer, `realProcessSignalPort` test | 26 |
| C07 | s12–s14 | adapter tests and fixtures (`admittedRunOf`, `realmAssertionFor`, `collectLogs`, time-claim tests, `client_secret` hygiene) | 24 |
| C08 | s14, s15 | adapter production: required establishment logger, realm unminted warn, `HttpPost` alias, `absentOf`, federated-grant test | 14 |
| C09 | s16–s18 | domain tests and fixtures (`hostConfigOf`, brand fixtures, declared-pair successor property) | 24 |
| C10 | s18–s20 | domain production: `DynamicsOrgHost`, `delegated-scope.ts`, wrapped authority-unavailable status, custody seconds, frozen `UnbrokeredAccess`, one header constant | 19 |
| C11 | s20, s21 | HITL tests: shared generators, in-memory HITL Redis, notification fixtures, truncation tests, `ResolvedReview` | 11 |
| C12 | s22 | HITL production: click refusal causes, remnant warn, `DecidedAction`, `UnknownRunAttempt`, `approval-display.ts` | 9 |
| C13 | s23, s24 | host shell: crash exit fail-safe, shared refusal renderer, `ApprovalAnswer` split, `RouteStep`, reaper record precedence, `OwnedPid` | 10 |
| C14 | follow-up | `ClockControl` types, AADSTS in the audit, stale labels and titles, CONTEXT.md rows, unknown-run click log | 2 + 5 leftovers |

Each implementer:
- read the Loom rules in full and stated an adherence marker before editing;
- verified each claim before fixing it, and wrote the test first for behaviour changes;
- reported `FIXED` or `NOT-FIXED` per finding.

## Validation and remediation

1. `REDIS_URL=redis://127.0.0.1:6380 bash scripts/verify.sh` (disposable Redis) is green, with 0 failures:
   - host: 5435 pass, 2 skip
   - framework: 4587 pass, 1 skip
   - the whole-project lint: no violations
2. The host test typecheck (all of `src`, tests included) has 470 errors, against the 482-error baseline. No file has more errors than in the baseline.
3. One registered `start remediation` (`pr72r3-remediation`, source `pr72r3-s01`), with `supportPaths` set to the dirty paths outside that slice's scope and `defectFamily: {"kind":"not-required"}`.
4. Commit and push. The outcome is reported as repair-checked.

## Left open (noted by implementers; no finding covers them)

- **Casts:**
  - `run-custody-cell.test.ts` still forges `BoundAuthority`, `EntraIdentityRef` and `AcquiredCredential`.
  - `run-composition.test.ts` casts an `EntraLeg` and an unbrokered `RunAuthority`.
  - `run-authority.property.test.ts` and `capability-authority.acceptance.test.ts` keep a few expectation-side `as never` and `as` casts.
- **Duplicate test helpers:**
  - `user-run-attribution.acceptance.test.ts` keeps its own initiator and seam loader.
  - `bot.test.ts` and `run-executor.test.ts` keep `RedisPort` fakes.
  - Two `userIdentityOf` helpers now exist.
  - `ContractWorld.advance` still takes a bare `number`.
- **Production follow-ups:**
  - `parseCustodySeconds` has no production caller.
  - The CT-2/CT-3 contracts still type `dynamicsOrgHost` as `string`, so the gate re-parses it.
  - `AttemptResolution`'s not-pending case could be split into two exact cases.
  - A parkable child failure inside a mapped node parks the root at the map node. The s04 pr-test-analyzer-1 test pins this behaviour; whether the map should wrap the child error is a design question.
- **Still open from round 2:**
  - the Redis guarded-write retry loops have no bound under persistent WATCH conflict;
  - delegated `unsupported_grant_type`/`invalid_resource` classification;
  - `String(e)` in team-token paths.
