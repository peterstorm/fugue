# PR #72 second remediation — agent identity redesign (whole-PR review-and-fix, round 2)

- **Branch:** `feat/agent-identity-redesign` (worktree `fugue-agent-identity`), reviewed at `cbf7dc38`.
- **Scope:** the whole PR diff against `main`, minus the `.claude/` plan and spec artifacts (`.claude/linter/` is kept). That is 354 files, reviewed as 26 explicit `files` slices because the whole scope exceeds the 240,000-unit read-coverage budget. Every in-scope file was reviewed.
- **Review runs (runs root `.claude/reviews/review-and-fix-runs`):** `pr72r2-s01` … `pr72r2-s26`. All 26 reached `done`. Seven reviewer attempts were refused for incomplete read coverage and admitted on their engine-issued attempt 2 (s11, s15, s16 ×2, s18, s26 pr-test-analyzer and others).
- **Roster per slice:** code-reviewer, silent-failure-hunter, pr-test-analyzer, type-design-analyzer, architecture-tech-lead (deepen) and code-simplifier (distill). Doc slices also had comment-analyzer.

## Engine counts (from `inspect --lineage`)

| | count |
|---|---|
| Findings | 278 |
| Surviving critical | 0 |
| Refuted critical | 0 |
| Advisory | 278 |

There are no surviving criticals, so there is no Declared Repair Group, no Historical RED and no selected check. Each slice's remediation uses `defectFamily: {"kind":"not-required"}`.

## Advisory dispositions (DECLARED; published per slice as `pr72r2-<slice>-policy`)

223 accepted, 50 deferred, 5 dismissed. Every decision and its reason is in the slice's published disposition record.

### Deferred (50)

- **Frozen contract surfaces (a Contract Revision, the user's call):**
  - CT-1 `run-authority-contract.ts`: s01 architecture-tech-lead-1 (catalog brands), s16 type-design-analyzer-2 (`audit as AuditPort`), s17 architecture-tech-lead-1 (`TokenEndpointTransport` abort signal), s19 type-design-analyzer-3 (`KeycloakLeg`), s19 type-design-analyzer-4 (`BoundAuthority` brand), s19 architecture-tech-lead-2 (auth.ts ↔ contract import cycle), s21 type-design-analyzer-1 (`IdentityConfigFault` non-empty ids), s21 architecture-tech-lead-1 (shared-kernel split).
  - CT-2 `capability-authority-contract.ts`: s15 type-design-analyzer-1 and architecture-tech-lead-3 (two custody defects share one `EstablishmentFault`; the production site now logs which), s16 silent-failure-hunter-2 and s20 silent-failure-hunter-2 (a malformed realm answer has no fault variant but `grant-missing`).
  - CT-1/CT-3 keyring and custody: s15 type-design-analyzer-3 (`CustodyKeyring` active-kid proof), s19 type-design-analyzer-5 and s20 type-design-analyzer-1 (`assignedScopes: ReadonlySet<string>`), s20 architecture-tech-lead-3 (adapter dependency bags in CT-3), s24 type-design-analyzer-3 (`AwaitingReauthorizationStatus.capability`).
- **Public `@fuguejs/framework` API or persisted format:** s04 silent-failure-hunter-1 (co-parked errors in the `node-parked` event), s04 type-design-analyzer-3 (typed park witness), s05 type-design-analyzer-2 (`AuthorityChangedCapability` brand), s19 silent-failure-hunter-1 (`authority-unconfigured` reason field), s24 architecture-tech-lead-3 (tagged checkpoint envelope; a migration decision), s24 type-design-analyzer-2 (moving the corrupt-store refusal into the run reader).
- **Accepted ADR convention (ADR-0104, the user's call):** s02 architecture-tech-lead-1, s21 architecture-tech-lead-3 (the domain/port re-export modules).
- **Multi-module restructurings, for a follow-up deepen pass:** s06 architecture-tech-lead-1, s07 architecture-tech-lead-3, s07 type-design-analyzer-3, s08 architecture-tech-lead-2/4/5, s09 architecture-tech-lead-2, s09 type-design-analyzer-1, s10 architecture-tech-lead-2/4/5, s13 architecture-tech-lead-3/4, s16 type-design-analyzer-1, s19 architecture-tech-lead-3, s20 architecture-tech-lead-1, s21 architecture-tech-lead-2, s23 architecture-tech-lead-2, s25 type-design-analyzer-1, s25 architecture-tech-lead-1 (split `hitl/service.ts`), s26 type-design-analyzer-2, s26 architecture-tech-lead-1 (BootError union), s26 architecture-tech-lead-2.
- **Tooling and ports the host does not have:** s01 silent-failure-hunter-1 (a metrics port for lost audit records), s01 architecture-tech-lead-2 (a call-count lint rule for INV-6).

### Dismissed (5)

- s03 architecture-tech-lead-2: the hand-written LC3 table is the property test's independent oracle.
- s03 code-simplifier-9: `check-identity-docs.ts` requires every status-matrix row's own cells.
- s04 type-design-analyzer-2: `coFailedNodeIds` is event-log evidence by design.
- s20 silent-failure-hunter-1: `authority-unavailable` is non-retriable, so `retry-exhausted` never wraps it.
- s23 type-design-analyzer-2: the Teams display name is never parsed, and the verified identity travels as `aadObjectId`.

### Corrections after implementation (published as `pr72r2-<slice>-policy-r2`)

Three accepted findings were reported NOT-FIXED with evidence and re-decided by a correction revision. The final totals are 220 accepted, 51 deferred and 7 dismissed. (Commit `72dde0c1`'s message says 53 deferred and 5 dismissed. These are the correct counts.)

- s16 architecture-tech-lead-1 → deferred. `composeRunAuthorityWiring`'s Err (`IdentityConfigFault`) and its `redis: RedisPort` input are fixed by frozen CT-1.
- s05 code-simplifier-1 → dismissed. The suggested cast would add a `TransitionOrdinal` mint site that `transition-ordinal.ts` forbids.
- s24 code-simplifier-3 → dismissed. `notificationContentOf` is the single notification-kind dispatch point.

Left open by implementers (noted, no finding covers them): the Redis guarded-write retry loops in `adapters/redis-connectivity.ts` have no bound under persistent WATCH conflict. Delegated `unsupported_grant_type` and `invalid_resource` still classify as `reauthorization-required{refused}`. The team-token paths still format thrown values with `String(e)`.

## Implementation clusters (parallel, disjoint file sets)

| Cluster | Slices | Area | Accepted |
|---|---|---|---|
| R1 | s01, s02, s03 (cortex file) | ADR and runbook wording; delete `packages/.claude/cortex-memory.local.md`, ignore `**/.claude/cortex-memory.local.md` | 8 |
| R2a | s03, s04 | framework DAG runtime and its tests (fenced `parkOn` re-check, `ParkClassification`, executor env) | 14 |
| R2b | s05, s04 (2) | framework checkpoint `transitions` ordinal (required on resume, one parser), dedup-key test, comments | 15 |
| R3a | s06, s07 | acceptance tests and `support/hitl-world.ts`, `acceptance-world.ts`, `credential-sentinel.ts` | 25 |
| R3b | s08 | `support/identity-fakes.ts`, `latency-budget.ts`, user-run attribution | 9 |
| R4a | s09, s10 | custody matrices, custody fixtures, handler tests, the restored sync spend-meter test | 21 |
| R4b | s11 | integration, middleware, matrix tests, exit guard | 9 |
| R5 | s12–s14, s15 tests | adapter tests and fixtures, supervisor reap harness | 27 |
| R6 | s15–s17 | adapter production (capability authority, delegation establishment, realm mint, token endpoint, wiring) | 12 |
| R7 | s17–s19 tests | domain tests and fixtures | 19 |
| R8 | s19–s21 | domain production (authority legs, config, run authority, token-endpoint error classification, token cache) | 17 |
| R9a | s21, s22 | HITL service tests | 11 |
| R9b | s23, s24 | HITL adapters, bot, run store, decision, run view | 20 |
| R10 | s25, s26, s05 (1), s11 (3) | host shell: service.ts, host.ts, handlers, auth, signals, supervisor exit, doc-lint | 16 |

Each implementer reads the Loom rules in full and states an adherence marker before editing. It verifies each claim before fixing it, writes the test first for behaviour changes, and reports `FIXED` or `NOT-FIXED` per finding. A finding reported `NOT-FIXED` with evidence gets a correction revision of its slice's disposition (deferred or dismissed), never a silent drop.

## Validation and remediation

1. `REDIS_URL=redis://127.0.0.1:6380 bash scripts/verify.sh` (disposable Redis) is green.
2. The host test typecheck (all of `src`, tests included) does not exceed the 482-error baseline.
3. One registered `start remediation` per slice, with `supportPaths` set to the dirty paths outside that slice's scope and `defectFamily: {"kind":"not-required"}`.
4. Commit and push; the outcome is reported as repair-checked.
