# PR #72 remediation — agent identity redesign (whole-PR review-and-fix)

- **Branch:** `feat/agent-identity-redesign` (worktree `fugue-agent-identity`)
- **Scope:** the whole PR diff against `main`, reviewed as 23 explicit `files` slices because the full scope exceeds the 240,000-unit read-coverage budget. Every slice was reviewed; no file of the PR is uncovered.
- **Review runs (runs root `.claude/reviews/review-and-fix-runs`):** `pr72-s01b`, `pr72-s02` … `pr72-s23` (with `pr72-s04b`). `pr72-s01` and `pr72-s04` were terminal-blocked on a reviewer's attempt 2. They were abandoned with `--superseded-by pr72-s01b` / `pr72-s04b`, and their slices were re-reviewed in full.
- **Roster per slice:** code-reviewer, silent-failure-hunter, pr-test-analyzer, type-design-analyzer, architecture-tech-lead (deepen) and code-simplifier (distill). Doc slices also had comment-analyzer.

## Engine counts (from `inspect --lineage`)

| | count |
|---|---|
| Findings | 262 |
| Surviving critical | 0 |
| Refuted critical | 0 |
| Advisory | 262 |

There are no surviving criticals, so there is no Declared Repair Group, no Historical RED and no selected check. The remediation's `defectFamily` is `{"kind":"not-required"}`. There are no refuted findings to audit.

## Advisory dispositions (DECLARED; published per slice)

Each slice's decisions are published by `start standalone-disposition` as run `pr72-<slice>-policy` (for example `pr72-s16-policy`), and each publication carries an engine receipt. The totals are 244 accepted, 16 deferred and 2 dismissed.

### Deferred (16)

- **Frozen contract surfaces.** Changing these is a contract revision, which is the user's decision:
  - pr72-s01b architecture-tech-lead-2 (port declarations vs the CT-2 types file).
  - pr72-s01b architecture-tech-lead-3 and pr72-s09 type-design-analyzer-4 (catalog brands declared in the CT-1 types file).
  - pr72-s01b architecture-tech-lead-4 (a `custody-unopenable` reason widens the CT-2 `ReauthorizationReason` union and the CT-3 persisted schema).
  - pr72-s08 architecture-tech-lead-5 (`CapabilityAuthorityDeps` in the CT-2 types file).
  - pr72-s09 architecture-tech-lead-4 (the CT-3 `*Fn` signature types).
- **Public `@fuguejs/framework` generic API redesign.** These would type the parked phase and the park predicate: pr72-s03 type-design-analyzer-1, type-design-analyzer-4 and architecture-tech-lead-1, and pr72-s04b type-design-analyzer-1. The typed re-check in `handleTerminalState` holds the invariant today.
- **Multi-module restructurings, left for a follow-up deepen pass:**
  - pr72-s13 architecture-tech-lead-3 (splitting the run-store adapter);
  - pr72-s15 architecture-tech-lead-2 (decomposing `HitlRunService`);
  - pr72-s17 architecture-tech-lead-2 (splitting `HostError` into boot and request unions);
  - pr72-s19 architecture-tech-lead-1 (a parametric `createAcceptanceWorld` for CT-4).

### Dismissed (2)

- pr72-s03 type-design-analyzer-2 and architecture-tech-lead-2: `coFailedNodeIds` on `node-parked` is intentional event-log audit data, documented at `types.ts:227`. The contradictory comment wording is fixed under comment-analyzer-2.

### Accepted (244)

Every other advisory is accepted. The claim is to be verified against the current code before it is fixed. Any accepted claim that verification shows to be false is corrected by publishing a fresh disposition revision; published history is never edited. The table at the end of this plan lists each accepted advisory with its implementation cluster.

## Implementation

The fixes are implemented in clusters with disjoint file sets. Phase A covers production code, docs and scripts:

| Cluster | Area |
|---|---|
| A1 | ADRs and docs |
| A2 | Framework park seam and wave execution |
| A3 | Host adapters |
| A4a | Domain: capability catalog, scope, config, custody keyring and token cache |
| A4b | Domain: run authority, host-error, acquisition faults and token-endpoint errors |
| A5a | HITL: bot, webhook, decision and identity |
| A5b | HITL core, run store and the Redis port (`setIfValues` folded into `setAllIfValues`) |
| A6 | `host.ts` and HTTP |
| A7 | Doc-lint scripts |

Phase B consolidates test fixtures:

| Cluster | Area |
|---|---|
| B2 | Adapter tests |
| B3 | Matrix, handler and integration tests, plus the shared admitted-run fixture |
| B4 | Acceptance tests and support |

Each fix follows `architecture.md` and `typescript-patterns.md` (FC/IS, parse don't validate, no casts on wire data, typed errors), plus `deepen` and `distill`.

## Validation

- `bun run typecheck`
- `bun run lint`
- `bun run check:docs`
- `bun scripts/check-identity-docs.ts`
- `bun run test:scripts`
- `bun run test`, against a disposable Redis (`REDIS_URL` set), so the Redis-gated suites run
- `bash scripts/verify.sh`, as a whole, against the same disposable Redis

### Validation evidence (2026-12-02, before remediation)

- `REDIS_URL=redis://127.0.0.1:6380 bash scripts/verify.sh`: exit 0. Lint reported no violations, and the doc-link check (21 files) and identity-doc check (6 docs) both pass. Test results:

  | Suite | Pass | Fail | Skip |
  |---|---|---|---|
  | scripts | 307 | 0 | 1 |
  | host | 4954 | 0 | – |
  | host signals | 10 | 0 | – |
  | framework | 4435 | 0 | 1 |
  | hitl-smoke | 10 | 0 | – |
  | examples | 23 | 0 | – |
  | ms-graph | 74 | 0 | – |
  | customer-summary | 257 | 0 | – |
- `bun run typecheck` is clean. `packages/host/tsconfig.json` excludes `src/__tests__` (as on `main`), so a separate tsc run includes the test files. It reports 484 errors against 486 on the pre-remediation baseline, and no file gained an error.

## Implementation outcome

Of the 244 accepted advisories, 232 are fixed as accepted. The other 12 turned out, on verification, not to be fully fixable or not to be true. Each was re-decided in a fresh correction revision (run `pr72-<slice>-policy-r2`, `revision.kind = correction`, previous = `pr72-<slice>-policy`). The final totals are 232 accepted, 24 deferred and 6 dismissed.

- **Deferred, because they need a frozen contract type change (the user's call):**
  - pr72-s05 silent-failure-hunter-1 (CT-2). The dropped custody cause is now logged at the boundary.
  - pr72-s05 type-design-analyzer-4 (CT-1). The runtime proof is fixed by `parseCustodyKeyring`.
  - pr72-s06 type-design-analyzer-1 (CT-1/CT-2 `audit` port).
  - pr72-s08 architecture-tech-lead-1 (CT-3 custody cell deps).
  - pr72-s13 silent-failure-hunter-1 (CT-2: the AADSTS code on `reauthorization-required`).
  - pr72-s14 type-design-analyzer-2 (CT-3 `capability: string`).
- **Deferred to a deepen pass:**
  - pr72-s14 architecture-tech-lead-2 (one module for the review hook and run-store job). The staged-record race is closed.
  - pr72-s16 type-design-analyzer-1 (tie the approval gate to its channel).
- **Dismissed as false positives, each verified:**
  - pr72-s09 silent-failure-hunter-1. `authority-unavailable` is non-retriable and never wrapped in `retry-exhausted`.
  - pr72-s07 architecture-tech-lead-3. The per-grant overload needs the narrowed branch (TS2322).
  - pr72-s22 code-simplifier-7. The explicit `originOf` parameter narrows `RunAuthority`.
  - pr72-s17 code-simplifier-4. The server-log/client-message split is intentional, and the finding proposed no change.

## Remediation

The engine rejects every dirty path that is outside the source run's scope and its support paths. Remediation is therefore one registered `start remediation` run, sourced from one review slice. Its `supportPaths` name every changed path outside that slice's scope, including this plan, the other slices' fixed files, new fixture modules and `.gitignore`. The input has `defectFamily: {"kind":"not-required"}`. The engine audits the paths, stages them in a temporary index and installs the verified index. The commit follows, then the push, with no force-push.

## Accepted advisories by cluster

| Slice | Finding | Cluster | Location |
|---|---|---|---|
| pr72-s01b | comment-analyzer-1 | A1 | `docs/adr/0104-new-ports-live-in-domain-port-flagged-convention-conflict.md:139` |
| pr72-s01b | comment-analyzer-2 | A1 | `docs/adr/0059-capability-failure-taxonomy.md:247` |
| pr72-s01b | comment-analyzer-3 | A1 | `docs/adr/0056-fic-variant-a-per-agent-client.md:92` |
| pr72-s01b | architecture-tech-lead-1 | A1 | `docs/adr/0054-capability-broker-port-passthrough.md:152` |
| pr72-s02 | comment-analyzer-1 | A1 | `docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md:138` |
| pr72-s02 | comment-analyzer-2 | A1 | `docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md:43` |
| pr72-s02 | architecture-tech-lead-1 | A1 | `docs/spikes/2026-06-10-spike-4-identity-chaining-e2e.md:127` |
| pr72-s03 | pr-test-analyzer-1 | A2 | `packages/framework/src/dag-runtime/executor.ts:297` |
| pr72-s03 | type-design-analyzer-3 | A2 | `packages/framework/src/dag-runtime/machine.ts:117` |
| pr72-s03 | comment-analyzer-1 | A2 | `packages/framework/src/dag-runtime/run-dag-stateful.ts:732` |
| pr72-s03 | comment-analyzer-2 | A2 | `packages/framework/src/dag-runtime/types.ts:227` |
| pr72-s03 | architecture-tech-lead-3 | A2 | `packages/framework/src/dag-runtime/run-dag-stateful.ts:771` |
| pr72-s03 | code-simplifier-1 | A2 | `packages/framework/src/dag-runtime/transition.ts:45` |
| pr72-s03 | code-simplifier-2 | A2 | `packages/framework/src/dag-runtime/run-dag-stateful.ts:337` |
| pr72-s04b | silent-failure-hunter-1 | A2 | `packages/framework/src/executor/run-dag.ts:296` |
| pr72-s04b | pr-test-analyzer-1 | A2 | `packages/framework/src/dag-runtime/wave-execution.ts:93` |
| pr72-s04b | pr-test-analyzer-2 | A2 | `packages/framework/src/__tests__/dag-park-seam.test.ts:1` |
| pr72-s04b | comment-analyzer-1 | A2 | `packages/framework/src/dag-runtime/wave-execution.ts:131` |
| pr72-s04b | comment-analyzer-2 | A2 | `packages/framework/src/dag-runtime/wave-execution.ts:262` |
| pr72-s04b | comment-analyzer-3 | A1 | `packages/host/docs/data-handling.md:47` |
| pr72-s04b | architecture-tech-lead-1 | A2 | `packages/framework/src/executor/run-dag.ts:252` |
| pr72-s04b | architecture-tech-lead-2 | A2 | `packages/framework/src/dag-runtime/wave-execution.ts:361` |
| pr72-s04b | code-simplifier-1 | A2 | `packages/framework/src/dag-runtime/wave-execution.ts:196` |
| pr72-s04b | code-simplifier-2 | A2 | `packages/framework/src/dag-runtime/wave-execution.ts:235` |
| pr72-s05 | silent-failure-hunter-1 | A3 | `packages/host/src/adapters/delegation-establishment.ts:132` |
| pr72-s05 | silent-failure-hunter-2 | A3 | `packages/host/src/adapters/entra-token-endpoint.ts:263` |
| pr72-s05 | type-design-analyzer-1 | A4a | `packages/host/src/adapters/capability-authority.ts:267` |
| pr72-s05 | type-design-analyzer-2 | A3 | `packages/host/src/adapters/delegation-establishment.ts:75` |
| pr72-s05 | type-design-analyzer-3 | A3 | `packages/host/src/adapters/broker-audit.ts:59` |
| pr72-s05 | type-design-analyzer-4 | A4a | `packages/host/src/adapters/custody-cipher.ts:74` |
| pr72-s05 | type-design-analyzer-5 | A5b | `packages/host/src/adapters/redis-connectivity.ts:335` |
| pr72-s05 | architecture-tech-lead-1 | A3 | `packages/host/src/adapters/realm-assertion-mint-http.ts:116` |
| pr72-s05 | architecture-tech-lead-2 | A3 | `packages/host/src/adapters/broker-audit.ts:59` |
| pr72-s05 | code-simplifier-1 | A3 | `packages/host/src/adapters/broker-audit.ts:59` |
| pr72-s05 | code-simplifier-2 | A3 | `packages/host/src/adapters/realm-assertion-mint-http.ts:116` |
| pr72-s05 | code-simplifier-3 | A4b | `packages/host/src/adapters/run-authority-admission.ts:46` |
| pr72-s05 | code-simplifier-4 | A3 | `packages/host/src/adapters/node-context-factory.ts:153` |
| pr72-s06 | pr-test-analyzer-1 | B2 | `packages/host/src/adapters/__tests__/delegated-custody-store-redis.test.ts:330` |
| pr72-s06 | type-design-analyzer-1 | A3 | `packages/host/src/adapters/run-authority-wiring.ts:251` |
| pr72-s06 | architecture-tech-lead-1 | B2 | `packages/host/src/adapters/__tests__/capability-authority.property.test.ts:72` |
| pr72-s06 | architecture-tech-lead-2 | A3 | `packages/host/src/adapters/run-composition.ts:109` |
| pr72-s06 | code-simplifier-1 | A3 | `packages/host/src/adapters/run-authority-wiring.ts:184` |
| pr72-s06 | code-simplifier-2 | A3 | `packages/host/src/adapters/run-composition.ts:109` |
| pr72-s06 | code-simplifier-3 | B2 | `packages/host/src/adapters/__tests__/capability-authority.property.test.ts:72` |
| pr72-s07 | silent-failure-hunter-1 | A5b | `packages/host/src/adapters/__tests__/redis-connectivity.test.ts:652` |
| pr72-s07 | pr-test-analyzer-1 | B2 | `packages/host/src/adapters/__tests__/run-authority-lifecycle.test.ts:458` |
| pr72-s07 | pr-test-analyzer-2 | B2 | `packages/host/src/adapters/__tests__/entra-agent-id-authority.test.ts:155` |
| pr72-s07 | type-design-analyzer-1 | B2 | `packages/host/src/adapters/__tests__/delegation-establishment.test.ts:113` |
| pr72-s07 | architecture-tech-lead-1 | B2 | `packages/host/src/adapters/__tests__/delegation-establishment.test.ts:166` |
| pr72-s07 | architecture-tech-lead-2 | B2 | `packages/host/src/adapters/__tests__/entra-token-endpoint.test.ts:120` |
| pr72-s07 | architecture-tech-lead-3 | B2 | `packages/host/src/adapters/__tests__/entra-token-endpoint.test.ts:180` |
| pr72-s07 | code-simplifier-1 | B2 | `packages/host/src/adapters/__tests__/entra-token-endpoint.test.ts:180` |
| pr72-s07 | code-simplifier-2 | B2 | `packages/host/src/adapters/__tests__/realm-assertion-mint-http.test.ts:105` |
| pr72-s07 | code-simplifier-3 | B2 | `packages/host/src/adapters/__tests__/run-authority-lifecycle.test.ts:245` |
| pr72-s07 | code-simplifier-4 | B2 | `packages/host/src/adapters/__tests__/entra-app-registration-authority.test.ts:224` |
| pr72-s08 | pr-test-analyzer-1 | B2 | `packages/host/src/adapters/__tests__/subject-token-registry.test.ts:22` |
| pr72-s08 | type-design-analyzer-1 | A4b | `packages/host/src/domain/authority-legs.ts:124` |
| pr72-s08 | type-design-analyzer-2 | A4b | `packages/host/src/domain/authority-legs.ts:152` |
| pr72-s08 | architecture-tech-lead-1 | A3 | `packages/host/src/adapters/__tests__/run-custody-cell.test.ts:330` |
| pr72-s08 | architecture-tech-lead-2 | B2 | `packages/host/src/adapters/__tests__/run-composition.test.ts:160` |
| pr72-s08 | architecture-tech-lead-3 | A3 | `packages/host/src/adapters/unwired-entra-agent-authority.ts:18` |
| pr72-s08 | architecture-tech-lead-4 | A4b | `packages/host/src/domain/authority-legs.ts:135` |
| pr72-s08 | code-simplifier-1 | A3 | `packages/host/src/adapters/unwired-realm-assertion-mint.ts:17` |
| pr72-s08 | code-simplifier-2 | A4b | `packages/host/src/domain/acquisition-fault.ts:121` |
| pr72-s08 | code-simplifier-3 | B2 | `packages/host/src/adapters/__tests__/run-composition.test.ts:409` |
| pr72-s08 | code-simplifier-4 | B2 | `packages/host/src/adapters/__tests__/run-authority-wiring.test.ts:234` |
| pr72-s09 | silent-failure-hunter-1 | A4b | `packages/host/src/domain/framework-error-http.ts:157` |
| pr72-s09 | pr-test-analyzer-1 | A4a | `packages/host/src/domain/config.ts:1` |
| pr72-s09 | type-design-analyzer-1 | A4a | `packages/host/src/domain/config.ts:177` |
| pr72-s09 | type-design-analyzer-2 | A4a | `packages/host/src/domain/capability-manager.ts:96` |
| pr72-s09 | type-design-analyzer-3 | A4a | `packages/host/src/domain/config.ts:146` |
| pr72-s09 | architecture-tech-lead-1 | A4a | `packages/host/src/domain/capability-scope.ts:203` |
| pr72-s09 | architecture-tech-lead-2 | A4a | `packages/host/src/domain/capability-manager.ts:96` |
| pr72-s09 | architecture-tech-lead-3 | A4a | `packages/host/src/domain/config.ts:166` |
| pr72-s09 | code-simplifier-1 | A4a | `packages/host/src/domain/entra-user-token.ts:38` |
| pr72-s09 | code-simplifier-2 | A4a | `packages/host/src/domain/config.ts:153` |
| pr72-s09 | code-simplifier-3 | A4a | `packages/host/src/domain/config.ts:72` |
| pr72-s09 | code-simplifier-4 | A4a | `packages/host/src/domain/capability-scope.ts:203` |
| pr72-s10 | pr-test-analyzer-1 | A4b | `packages/host/src/domain/__tests__/acquisition-fault.property.test.ts:335` |
| pr72-s10 | type-design-analyzer-1 | A4b | `packages/host/src/domain/run-authority.ts:630` |
| pr72-s10 | type-design-analyzer-2 | A4b | `packages/host/src/domain/run-authority.ts:547` |
| pr72-s10 | type-design-analyzer-3 | A4b | `packages/host/src/domain/run-authority.ts:148` |
| pr72-s10 | architecture-tech-lead-1 | A4b | `packages/host/src/domain/run-authority.ts:262` |
| pr72-s10 | architecture-tech-lead-2 | A4b | `packages/host/src/domain/host-error.ts:639` |
| pr72-s10 | architecture-tech-lead-3 | A4b | `packages/host/src/domain/host-error.ts:1070` |
| pr72-s10 | code-simplifier-1 | A4b | `packages/host/src/domain/run-authority.ts:622` |
| pr72-s10 | code-simplifier-2 | A4b | `packages/host/src/domain/__tests__/acquisition-fault.property.test.ts:335` |
| pr72-s10 | code-simplifier-3 | A4b | `packages/host/src/domain/run-authority-contract.ts:62` |
| pr72-s10 | code-simplifier-4 | A4b | `packages/host/src/domain/host-error.ts:639` |
| pr72-s11 | pr-test-analyzer-1 | A4a | `packages/host/src/domain/__tests__/capability-scope.test.ts:260` |
| pr72-s11 | pr-test-analyzer-2 | A4b | `packages/host/src/domain/__tests__/authority-legs.test.ts:385` |
| pr72-s11 | architecture-tech-lead-1 | A4a | `packages/host/src/domain/__tests__/capability-scope.test.ts:260` |
| pr72-s11 | architecture-tech-lead-2 | A4a | `packages/host/src/domain/__tests__/capability-catalog.test.ts:671` |
| pr72-s11 | code-simplifier-1 | A4b | `packages/host/src/domain/__tests__/delegated-custody.property.test.ts:778` |
| pr72-s11 | code-simplifier-2 | A4b | `packages/host/src/domain/__tests__/decide-redeem-step.property.test.ts:444` |
| pr72-s11 | code-simplifier-3 | A4b | `packages/host/src/domain/__tests__/decide-redeem-step.property.test.ts:392` |
| pr72-s11 | code-simplifier-4 | A4b | `packages/host/src/domain/__tests__/custody-release.property.test.ts:76` |
| pr72-s11 | code-simplifier-5 | A4a | `packages/host/src/domain/__tests__/capability-catalog.test.ts:43` |
| pr72-s12 | type-design-analyzer-1 | A4a | `packages/host/src/domain/token-cache.ts:42` |
| pr72-s12 | architecture-tech-lead-1 | A4b | `packages/host/src/domain/__tests__/run-authority.property.test.ts:729` |
| pr72-s12 | architecture-tech-lead-2 | A4a | `packages/host/src/domain/token-cache.ts:44` |
| pr72-s12 | code-simplifier-1 | A4b | `packages/host/src/domain/__tests__/federated-assertion.test.ts:27` |
| pr72-s12 | code-simplifier-2 | A4a | `packages/host/src/domain/__tests__/entra-user-token.test.ts:330` |
| pr72-s12 | code-simplifier-3 | A4b | `packages/host/src/domain/__tests__/token-endpoint-error.property.test.ts:403` |
| pr72-s12 | code-simplifier-4 | A4b | `packages/host/src/domain/__tests__/jwt-validation.test.ts:201` |
| pr72-s12 | code-simplifier-5 | A4a | `packages/host/src/domain/token-cache.ts:4` |
| pr72-s12 | code-simplifier-6 | A4a | `packages/host/src/domain/token-cache.ts:87` |
| pr72-s13 | silent-failure-hunter-1 | A4b | `packages/host/src/domain/token-endpoint-error.ts:127` |
| pr72-s13 | silent-failure-hunter-2 | A5b | `packages/host/src/hitl/adapters/run-executor.ts:294` |
| pr72-s13 | silent-failure-hunter-3 | A5a | `packages/host/src/hitl/adapters/bot/messages-handler.ts:330` |
| pr72-s13 | silent-failure-hunter-4 | A5b | `packages/host/src/hitl/adapters/run-store.ts:1022` |
| pr72-s13 | pr-test-analyzer-1 | A5a | `packages/host/src/hitl/adapters/bot/notifier.ts:92` |
| pr72-s13 | type-design-analyzer-1 | A5b | `packages/host/src/hitl/adapters/run-store.ts:1183` |
| pr72-s13 | type-design-analyzer-2 | A5b | `packages/host/src/hitl/adapters/run-executor.ts:294` |
| pr72-s13 | type-design-analyzer-3 | A5a | `packages/host/src/hitl/adapters/bot/messages-handler.ts:100` |
| pr72-s13 | type-design-analyzer-4 | A5a | `packages/host/src/hitl/adapters/decision-store.ts:56` |
| pr72-s13 | architecture-tech-lead-1 | A5a | `packages/host/src/hitl/adapters/bot/messages-handler.ts:100` |
| pr72-s13 | architecture-tech-lead-2 | A5b | `packages/host/src/hitl/adapters/run-store.ts:478` |
| pr72-s13 | code-simplifier-1 | A5a | `packages/host/src/hitl/adapters/bot/notifier.ts:73` |
| pr72-s13 | code-simplifier-2 | A5a | `packages/host/src/hitl/adapters/decision-store.ts:245` |
| pr72-s13 | code-simplifier-3 | A5a | `packages/host/src/hitl/adapters/bot/__tests__/bot.test.ts:702` |
| pr72-s13 | code-simplifier-4 | B2 | `packages/host/src/hitl/adapters/bot/messages-handler.ts:111` |
| pr72-s14 | silent-failure-hunter-1 | A5a | `packages/host/src/hitl/identity.ts:65` |
| pr72-s14 | type-design-analyzer-1 | A5a | `packages/host/src/hitl/run-store-job.ts:377` |
| pr72-s14 | type-design-analyzer-2 | A5b | `packages/host/src/hitl/run-status.ts:51` |
| pr72-s14 | type-design-analyzer-3 | A5a | `packages/host/src/hitl/identity.ts:65` |
| pr72-s14 | architecture-tech-lead-1 | A5a | `packages/host/src/hitl/adapters/webhook-notifier.ts:68` |
| pr72-s14 | architecture-tech-lead-2 | A5a | `packages/host/src/hitl/run-store-job.ts:197` |
| pr72-s14 | code-simplifier-1 | A5a | `packages/host/src/hitl/identity.ts:99` |
| pr72-s14 | code-simplifier-2 | A5a | `packages/host/src/hitl/adapters/webhook-notifier.ts:64` |
| pr72-s14 | code-simplifier-3 | A5a | `packages/host/src/hitl/decision.ts:208` |
| pr72-s14 | code-simplifier-4 | A5b | `packages/host/src/hitl/adapters/__tests__/redis-stores.test.ts:249` |
| pr72-s14 | code-simplifier-5 | A5b | `packages/host/src/hitl/adapters/__tests__/redis-stores.test.ts:156` |
| pr72-s15 | silent-failure-hunter-1 | A5b | `packages/host/src/hitl/service.ts:409` |
| pr72-s15 | pr-test-analyzer-1 | A5b | `packages/host/src/hitl/service.ts:532` |
| pr72-s15 | pr-test-analyzer-2 | A5b | `packages/host/src/hitl/service.ts:1104` |
| pr72-s15 | type-design-analyzer-1 | A5b | `packages/host/src/hitl/service.ts:409` |
| pr72-s15 | type-design-analyzer-2 | A5b | `packages/host/src/hitl/service.ts:349` |
| pr72-s15 | type-design-analyzer-3 | A5b | `packages/host/src/hitl/service.ts:393` |
| pr72-s15 | architecture-tech-lead-1 | A5b | `packages/host/src/hitl/service.ts:347` |
| pr72-s15 | architecture-tech-lead-3 | A5b | `packages/host/src/hitl/service.ts:393` |
| pr72-s15 | code-simplifier-1 | A5b | `packages/host/src/hitl/service.ts:730` |
| pr72-s15 | code-simplifier-2 | A5b | `packages/host/src/hitl/service.ts:880` |
| pr72-s15 | code-simplifier-3 | A5b | `packages/host/src/hitl/service.ts:667` |
| pr72-s15 | code-simplifier-4 | B2 | `packages/host/src/hitl/__tests__/decision.property.test.ts:54` |
| pr72-s15 | code-simplifier-5 | A5b | `packages/host/src/hitl/__tests__/run-status.property.test.ts:76` |
| pr72-s16 | pr-test-analyzer-1 | A6 | `packages/host/src/host.ts:287` |
| pr72-s16 | type-design-analyzer-1 | A5b | `packages/host/src/hitl/types.ts:171` |
| pr72-s16 | type-design-analyzer-2 | A5b | `packages/host/src/hitl/types.ts:227` |
| pr72-s16 | type-design-analyzer-3 | A6 | `packages/host/src/host.ts:1356` |
| pr72-s16 | architecture-tech-lead-1 | B3 | `packages/host/src/hitl/__tests__/service.test.ts:255` |
| pr72-s16 | architecture-tech-lead-2 | A5b | `packages/host/src/hitl/__tests__/service.test.ts:290` |
| pr72-s16 | architecture-tech-lead-3 | A6 | `packages/host/src/http/handlers/runs.ts:100` |
| pr72-s16 | code-simplifier-1 | A6 | `packages/host/src/http/handlers/run-dag.ts:365` |
| pr72-s16 | code-simplifier-2 | A6 | `packages/host/src/http/handlers/run-dag.ts:567` |
| pr72-s16 | code-simplifier-3 | A6 | `packages/host/src/http/delegated-token-header.ts:25` |
| pr72-s16 | code-simplifier-4 | A5b | `packages/host/src/hitl/__tests__/service.test.ts:392` |
| pr72-s16 | code-simplifier-5 | A5b | `packages/host/src/hitl/__tests__/service.test.ts:297` |
| pr72-s16 | code-simplifier-6 | A5b | `packages/host/src/hitl/types.ts:227` |
| pr72-s17 | pr-test-analyzer-1 | A6 | `packages/host/src/http/router.ts:126` |
| pr72-s17 | architecture-tech-lead-1 | A5b | `packages/host/src/ports.ts:248` |
| pr72-s17 | architecture-tech-lead-3 | B4 | `packages/host/src/__tests__/acceptance/authority-drift.acceptance.test.ts:454` |
| pr72-s17 | code-simplifier-1 | B4 | `packages/host/src/__tests__/acceptance/capability-authority-budget.acceptance.test.ts:125` |
| pr72-s17 | code-simplifier-2 | B4 | `packages/host/src/__tests__/acceptance/capability-authority-budget.acceptance.test.ts:85` |
| pr72-s17 | code-simplifier-3 | B4 | `packages/host/src/__tests__/acceptance/authority-drift.acceptance.test.ts:262` |
| pr72-s17 | code-simplifier-4 | A6 | `packages/host/src/http/middleware/auth.ts:233` |
| pr72-s18 | code-reviewer-1 | B4 | `packages/host/src/__tests__/acceptance/.impeccable/hook.cache.json:1` |
| pr72-s18 | pr-test-analyzer-1 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:440` |
| pr72-s18 | pr-test-analyzer-2 | B4 | `packages/host/src/__tests__/acceptance/.impeccable/hook.cache.json:1` |
| pr72-s18 | type-design-analyzer-1 | B4 | `packages/host/src/__tests__/acceptance/run-authority-admission.acceptance.test.ts:348` |
| pr72-s18 | type-design-analyzer-2 | B4 | `packages/host/src/__tests__/acceptance/.impeccable/hook.cache.json:1` |
| pr72-s18 | architecture-tech-lead-1 | B4 | `packages/host/src/__tests__/acceptance/hitl-decision-record.acceptance.test.ts:350` |
| pr72-s18 | architecture-tech-lead-2 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:335` |
| pr72-s18 | architecture-tech-lead-3 | B4 | `packages/host/src/__tests__/acceptance/delegated-continuation.acceptance.test.ts:165` |
| pr72-s18 | architecture-tech-lead-4 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:596` |
| pr72-s18 | architecture-tech-lead-5 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:354` |
| pr72-s18 | architecture-tech-lead-6 | B4 | `packages/host/src/__tests__/acceptance/.impeccable/hook.cache.json:1` |
| pr72-s18 | code-simplifier-1 | B4 | `packages/host/src/__tests__/acceptance/hitl-decision-record.acceptance.test.ts:121` |
| pr72-s18 | code-simplifier-2 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:335` |
| pr72-s18 | code-simplifier-3 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:354` |
| pr72-s18 | code-simplifier-4 | B4 | `packages/host/src/__tests__/acceptance/run-reauthorization.acceptance.test.ts:596` |
| pr72-s18 | code-simplifier-5 | B4 | `packages/host/src/__tests__/acceptance/run-authority-admission.acceptance.test.ts:353` |
| pr72-s18 | code-simplifier-6 | B4 | `packages/host/src/__tests__/acceptance/hitl-decision-record.acceptance.test.ts:350` |
| pr72-s18 | code-simplifier-7 | B4 | `packages/host/src/__tests__/acceptance/.impeccable/hook.cache.json:1` |
| pr72-s19 | silent-failure-hunter-1 | B4 | `packages/host/src/__tests__/acceptance/support/hitl-world.ts` |
| pr72-s19 | pr-test-analyzer-1 | B4 | `packages/host/src/__tests__/acceptance/support/credential-sentinel.ts:244` |
| pr72-s19 | pr-test-analyzer-2 | B4 | `packages/host/src/__tests__/acceptance/support/credential-sentinel.ts:141` |
| pr72-s19 | type-design-analyzer-1 | B4 | `packages/host/src/__tests__/acceptance/support/identity-fakes.ts:300` |
| pr72-s19 | type-design-analyzer-2 | B4 | `packages/host/src/__tests__/acceptance/user-run-attribution.acceptance.test.ts:352` |
| pr72-s19 | type-design-analyzer-3 | B4 | `packages/host/src/__tests__/acceptance/support/credential-sentinel.ts:65` |
| pr72-s19 | architecture-tech-lead-2 | B4 | `packages/host/src/__tests__/acceptance/support/hitl-world.ts:504` |
| pr72-s19 | architecture-tech-lead-3 | B4 | `packages/host/src/__tests__/acceptance/support/hitl-world.ts:513` |
| pr72-s19 | architecture-tech-lead-4 | B4 | `packages/host/src/__tests__/acceptance/support/identity-fakes.ts:228` |
| pr72-s19 | code-simplifier-1 | B4 | `packages/host/src/__tests__/acceptance/support/hitl-world.ts:504` |
| pr72-s19 | code-simplifier-2 | B4 | `packages/host/src/__tests__/acceptance/user-run-attribution.acceptance.test.ts:455` |
| pr72-s19 | code-simplifier-3 | B4 | `packages/host/src/__tests__/acceptance/support/hitl-world.ts:513` |
| pr72-s19 | code-simplifier-4 | B4 | `packages/host/src/__tests__/acceptance/support/identity-fakes.ts:228` |
| pr72-s19 | code-simplifier-5 | B4 | `packages/host/src/__tests__/acceptance/support/hitl-world.ts:350` |
| pr72-s20 | pr-test-analyzer-1 | B3 | `packages/host/src/__tests__/broker-selection.test.ts:262` |
| pr72-s20 | type-design-analyzer-1 | B3 | `packages/host/src/__tests__/custody-reestablishment.matrix.test.ts:138` |
| pr72-s20 | type-design-analyzer-2 | B3 | `packages/host/src/__tests__/authority-mode.matrix.test.ts:559` |
| pr72-s20 | architecture-tech-lead-1 | B3 | `packages/host/src/__tests__/boot-identity-refusal.test.ts:63` |
| pr72-s20 | architecture-tech-lead-2 | B3 | `packages/host/src/__tests__/custody-release.matrix.test.ts:207` |
| pr72-s20 | architecture-tech-lead-3 | B3 | `packages/host/src/__tests__/custody-reestablishment.matrix.test.ts:867` |
| pr72-s20 | architecture-tech-lead-4 | B3 | `packages/host/src/__tests__/custody-reestablishment.matrix.test.ts:156` |
| pr72-s20 | code-simplifier-1 | B3 | `packages/host/src/__tests__/boot-capability-catalog.test.ts:36` |
| pr72-s20 | code-simplifier-2 | B3 | `packages/host/src/__tests__/boot-capability-catalog.test.ts:226` |
| pr72-s20 | code-simplifier-3 | B3 | `packages/host/src/__tests__/custody-release.matrix.test.ts:207` |
| pr72-s20 | code-simplifier-4 | B3 | `packages/host/src/__tests__/custody-release.matrix.test.ts:392` |
| pr72-s21 | type-design-analyzer-1 | B3 | `packages/host/src/__tests__/handlers/router.test.ts:62` |
| pr72-s21 | type-design-analyzer-2 | B3 | `packages/host/src/__tests__/delegated-custody-store-fake.test.ts:48` |
| pr72-s21 | architecture-tech-lead-1 | B3 | `packages/host/src/__tests__/handlers/hitl-http.test.ts:75` |
| pr72-s21 | architecture-tech-lead-2 | B3 | `packages/host/src/__tests__/handlers/manifest-authority.test.ts:436` |
| pr72-s21 | architecture-tech-lead-3 | B3 | `packages/host/src/__tests__/delegated-audience.matrix.test.ts:373` |
| pr72-s21 | code-simplifier-1 | B3 | `packages/host/src/__tests__/delegated-audience.matrix.test.ts:373` |
| pr72-s21 | code-simplifier-2 | B3 | `packages/host/src/__tests__/delegated-audience.matrix.test.ts:685` |
| pr72-s21 | code-simplifier-3 | B3 | `packages/host/src/__tests__/delegated-audience.matrix.test.ts:586` |
| pr72-s21 | code-simplifier-4 | B3 | `packages/host/src/__tests__/handlers/hitl-http.test.ts:29` |
| pr72-s21 | code-simplifier-5 | B3 | `packages/host/src/__tests__/handlers/manifest-authority.test.ts:346` |
| pr72-s22 | pr-test-analyzer-1 | B3 | `packages/host/src/__tests__/integration/mapped-process-resume.test.ts:50` |
| pr72-s22 | pr-test-analyzer-2 | B3 | `packages/host/src/__tests__/middleware/auth.test.ts:274` |
| pr72-s22 | type-design-analyzer-1 | B3 | `packages/host/src/__tests__/handlers/run-dag-authority.test.ts:70` |
| pr72-s22 | architecture-tech-lead-1 | B3 | `packages/host/src/__tests__/handlers/run-dag-authority.test.ts:93` |
| pr72-s22 | architecture-tech-lead-2 | B3 | `packages/host/src/__tests__/integration/mapped-host-composition.test.ts:103` |
| pr72-s22 | code-simplifier-1 | B3 | `packages/host/src/__tests__/handlers/run-dag-authority.test.ts:232` |
| pr72-s22 | code-simplifier-2 | B3 | `packages/host/src/__tests__/handlers/run-dag-authority.test.ts:439` |
| pr72-s22 | code-simplifier-3 | B3 | `packages/host/src/__tests__/handlers/run-dag.test.ts:107` |
| pr72-s22 | code-simplifier-4 | B3 | `packages/host/src/__tests__/minting-handle.matrix.test.ts:627` |
| pr72-s22 | code-simplifier-5 | B3 | `packages/host/src/__tests__/minting-handle.matrix.test.ts:365` |
| pr72-s22 | code-simplifier-6 | B3 | `packages/host/src/__tests__/integration/mapped-host-composition.test.ts:41` |
| pr72-s22 | code-simplifier-7 | B3 | `packages/host/src/__tests__/integration/mapped-host-composition.test.ts:173` |
| pr72-s22 | code-simplifier-8 | B3 | `packages/host/src/__tests__/node-context-factory.test.ts:63` |
| pr72-s22 | code-simplifier-9 | B3 | `packages/host/src/__tests__/integration/full-lifecycle.test.ts:41` |
| pr72-s23 | silent-failure-hunter-1 | A7 | `scripts/check-identity-docs.ts:399` |
| pr72-s23 | pr-test-analyzer-1 | B3 | `packages/host/src/__tests__/supervisor/supervisor.test.ts:301` |
| pr72-s23 | type-design-analyzer-1 | A7 | `scripts/check-identity-docs.ts:451` |
| pr72-s23 | type-design-analyzer-2 | A7 | `scripts/check-identity-docs.ts:286` |
| pr72-s23 | architecture-tech-lead-1 | A7 | `scripts/verify.sh:8` |
| pr72-s23 | architecture-tech-lead-2 | B3 | `packages/host/src/__tests__/run-deadline.matrix.test.ts:142` |
| pr72-s23 | code-simplifier-1 | A7 | `scripts/__tests__/check-identity-docs.test.ts:152` |
| pr72-s23 | code-simplifier-2 | A7 | `scripts/__tests__/adr-supersession.test.ts:75` |
| pr72-s23 | code-simplifier-3 | B3 | `packages/host/src/__tests__/supervisor/supervisor.test.ts:289` |
| pr72-s23 | code-simplifier-4 | B3 | `packages/host/src/__tests__/run-deadline.matrix.test.ts:79` |
| pr72-s23 | code-simplifier-5 | B3 | `packages/host/src/__tests__/run-deadline.matrix.test.ts:160` |
| pr72-s23 | code-simplifier-6 | B3 | `packages/host/src/__tests__/subject-token-teardown.test.ts:205` |
