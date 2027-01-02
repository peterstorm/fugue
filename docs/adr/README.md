# Architecture Decision Records

Numbered, immutable decision records for the framework runtime. New ADRs append; existing ADRs gain `Status: Superseded by ADR NNNN` lines rather than disappearing.

## Reading order for newcomers

Start with these to understand the runtime as it stands today:

1. [ADR 0001](0001-single-package-layered-modules.md) — package layout.
2. [ADR 0021](0021-single-path-runtime.md) — current execution path (subsumes 0002, 0007).
3. [ADR 0019](0019-runtime-routing-predicate.md) — what triggers the durable runtime.
4. [ADR 0017](0017-derive-deps-from-edges.md) — DAG topology model.
5. [ADR 0016](0016-structural-match-predicates.md) — conditional-edge predicates.
6. [ADR 0008](0008-event-envelope-and-time.md) + [ADR 0014](0014-idempotent-appendevent.md) — durability invariants.
7. [ADR 0064](0064-supervisor-process-per-tenant-http-over-uds.md) — entry point for the multi-tenant single-host architecture.

## Index

| ADR | Title | Status |
|-----|-------|--------|
| [0001](0001-single-package-layered-modules.md) | Single package, layered modules | Accepted |
| [0002](0002-rundag-backcompat-shim.md) | `runDag` back-compat shim | Superseded by 0021 |
| [0003](0003-event-sourcing-redis-streams.md) | Event sourcing via Redis Streams | Accepted (timestamp-source superseded by 0008) |
| [0004](0004-traceevent-post-transition.md) | `TraceEvent` post-transition with FROM/TO | Accepted |
| [0005](0005-retry-layering.md) | Retry layering — inner machine, outer queue | Accepted |
| [0006](0006-joblike-minimal-write-side.md) | `JobLike` minimal write-side | Accepted |
| [0007](0007-rundag-legacy-fast-path.md) | Legacy fast path opt-in | Superseded by 0021 |
| [0008](0008-event-envelope-and-time.md) | Event envelope with `recordedAtMs` | Accepted |
| [0009](0009-runtime-routing-by-node-config.md) | Routing by node config | Accepted (amended by 0019) |
| [0010](0010-queue-payload-envelope.md) | Queue `{state, context}` envelope | Accepted |
| [0011](0011-queue-retry-config-single-source.md) | Queue retry config — single source | Accepted |
| [0012](0012-tool-call-surface.md) | LLM tool-call surface + GenAI tracing | Accepted |
| [0013](0013-onhumanreview-hook-crash-retry.md) | `onHumanReview` hook-crash retry | Accepted |
| [0014](0014-idempotent-appendevent.md) | Deterministic dedup keys | Accepted |
| [0015](0015-conditional-edges.md) | Conditional edges | Accepted (`when` payload superseded by 0016) |
| [0016](0016-structural-match-predicates.md) | Structural-match predicates | Accepted |
| [0017](0017-derive-deps-from-edges.md) | Derive deps from edges | Accepted |
| [0018](0018-onbackground-on-state-machine-path.md) | `onBackground` on the SM path | Accepted |
| [0019](0019-runtime-routing-predicate.md) | Routing predicate — full disjunction | Accepted |
| [0020](0020-ontrace-vs-run-end-ordering.md) | `onTrace` precedes `run-end` | Accepted |
| [0021](0021-single-path-runtime.md) | Single-path runtime | Accepted |
| [0022](0022-legacy-path-retirement-criteria.md) | Legacy-path retirement criteria | Accepted |
| [0023](0023-genai-semconv-source-of-truth.md) | OTel GenAI semconv as source of truth for LLM telemetry | Accepted |
| [0024](0024-llm-types-in-types-layer.md) | LLM types in types layer | Accepted |
| [0025](0025-freshness-witness-contract.md) | Freshness witness contract (Phase 3) | Accepted |
| [0026](0026-human-intervention-telemetry.md) | Human intervention as first-class telemetry | Accepted |
| [0027](0027-confidence-calibration-workflow.md) | Bucketed confidence calibration workflow | Accepted |
| [0028](0028-function-based-predicates.md) | Function-based predicates with confidence gating | Accepted |
| [0029](0029-mandatory-routing-decisions.md) | Mandatory routing decisions on wave-done | Accepted |
| [0030](0030-state-machine-pure-transitions.md) | Pure state machine transitions | Accepted |
| [0031](0031-immutable-registry-snapshot.md) | Immutable registry snapshot | Accepted |
| [0032](0032-framework-independence.md) | Framework independence | Accepted |
| [0033](0033-dag-registration-host-contract.md) | DAG registration host contract | Accepted |
| [0034](0034-raw-git-via-bun-spawn.md) | Raw git via Bun.spawn | Accepted |
| [0035](0035-hono-http-server.md) | Hono HTTP server | Accepted |
| [0036](0036-layered-error-handling.md) | Layered error handling | Accepted |
| [0037](0037-pure-concurrency-limiter.md) | Pure concurrency limiter | Accepted |
| [0038](0038-pure-circuit-breaker.md) | Pure circuit breaker | Accepted |
| [0039](0039-big-bang-rename.md) | Big-bang rename @ai-summary → @fugue | Accepted |
| [0040](0040-single-instance-in-memory-state.md) | Single instance in-memory state | Accepted |
| [0041](0041-separate-dags-repository.md) | Separate DAGs repository | Accepted |
| [0042](0042-config-via-zod-env-yaml.md) | Config via Zod env/YAML | Accepted |
| [0043](0043-otel-tracing-for-host-operations.md) | OTel tracing for host operations | Accepted |
| [0044](0044-thin-factories-bootstrap-composition.md) | Thin vendor exporter factories with bootstrap composition | Superseded (app removed) |
| [0045](0045-composite-span-exporter-fault-isolation.md) | `CompositeSpanExporter` fault-isolation policy | Accepted |
| [0046](0046-init-tracing-accepts-exporter-list.md) | `initTracing` accepts a `SpanExporter` or non-empty exporter list | Accepted |
| [0047](0047-azure-foundry-sdks-hard-dependencies.md) | Azure / Foundry SDKs as hard dependencies | Accepted |
| [0048](0048-domain-events-via-applicationinsights-sdk.md) | Domain events and metrics via the Application Insights SDK | Accepted |
| [0049](0049-foundry-native-eval-path-selectable.md) | Foundry-native evaluation path, selectable at run time | Retired (app removed) |
| [0050](0050-backend-selection-in-app-config.md) | Observability backend selection in the app config layer | Superseded by 0115 |
| [0051](0051-extensible-capability-registry.md) | Extensible capability registry | Accepted |
| [0052](0052-document-source-capability.md) | Document-source capability (generic file reads, MS Graph adapter) | Accepted |
| [0053](0053-per-invocation-capability-axis.md) | Per-invocation capability axis (`mintFor`) | Accepted (amends 0051). Partially superseded by [0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md) (the host broker is run-bound and never reads `inv.origin`; no user token exchange per [0094](0094-per-capability-authority-mode-no-user-exchange.md)). The per-invocation authority axis stands |
| [0054](0054-capability-broker-port-passthrough.md) | `CapabilityBroker` port + pass-through default; Keycloak/Entra impl in host | Partially superseded by [0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md) (the live host broker is run-bound and does not dispatch on the origin; no user token exchange per [0094](0094-per-capability-authority-mode-no-user-exchange.md)). The framework port and pass-through default stand |
| [0055](0055-one-entra-app-per-trust-boundary.md) | One Entra app per trust boundary (`fugue-agents`) | Superseded by [0093](0093-per-agent-entra-identity.md) |
| [0056](0056-fic-variant-a-per-agent-client.md) | FIC Variant A — one federated identity credential per agent-type client | Partially superseded by [0094](0094-per-capability-authority-mode-no-user-exchange.md) (no user-subject assertion; credentials on the per-agent identity per [0093](0093-per-agent-entra-identity.md)). One credential per agent-type client and its exact `issuer`/`subject`/`audience` stand |
| [0057](0057-keycloak-optional-scopes-mirror-permissions.md) | Keycloak optional client scopes mirror downstream permissions | Accepted (amended by [0098](0098-every-realm-mint-requests-entra-exchange-capability-and-the-assertion-is-inspected-before-entra-egress.md)) |
| [0058](0058-two-path-inbound-host-auth.md) | Two-path inbound host auth (opaque `fug_` + `fugue-platform` JWT) | Partially superseded by [0094](0094-per-capability-authority-mode-no-user-exchange.md) (no user token exchange; the 2026-06-12 subject-token amendment is void). The inbound paths stand |
| [0059](0059-capability-failure-taxonomy.md) | Capability failure taxonomy — typed `FrameworkError` variants, fail-closed before Entra | Accepted (amended by [0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md)) |
| [0060](0060-hitl-suspend-resume-primitive.md) | Durable human-in-the-loop — first-class suspend/resume primitive | Accepted |
| [0061](0061-per-team-dag-image-scoping.md) | Per-team DAG image scoping — shared monorepo, one image per team (trust boundary) | Accepted |
| [0062](0062-team-modeling-via-realm-roles.md) | Team modeling via realm roles (role name == team name) | Accepted |
| [0063](0063-teams-claim-defensive-parse.md) | `teams` claim defensive parse in the pure validator (no Zod) | Accepted |
| [0064](0064-supervisor-process-per-tenant-http-over-uds.md) | Supervisor + process-per-tenant workers, HTTP-over-UDS (A3 hybrid) | Accepted |
| [0065](0065-thin-init-supervisor-readopt-via-redis-registry.md) | Thin init (PID 1) + supervisor re-adoption via Redis worker-registry | Accepted |
| [0066](0066-ipc-unix-domain-socket-carrying-http.md) | IPC — Unix domain socket carrying HTTP between supervisor and worker | Accepted |
| [0067](0067-per-tenant-redis-acl-isolation.md) | Per-tenant Redis isolation — one ACL user per tenant, tenant-prefixed keys | Accepted |
| [0068](0068-tenant-registry-redis-pubsub-fail-closed.md) | Tenant registry — Redis-backed metadata, pub/sub propagation, fail-closed | Accepted |
| [0069](0069-per-tenant-secrets-nondereferenceable-reference-secretssource-port.md) | Per-tenant secrets — spawn-time env from non-dereferenceable reference, `SecretsSource` port | Accepted |
| [0070](0070-worker-lifecycle-lazy-spawn-idle-evict-eager-pin.md) | Worker lifecycle — lazy spawn + idle-evict, eager-pin | Accepted |
| [0071](0071-crash-policy-sync-fail-fast-hitl-durable-resume.md) | Crash policy — sync runs fail fast, HITL runs resume from durable checkpoint | Accepted |
| [0072](0072-resource-enforcement-single-pod-admission-heap-cap.md) | Resource enforcement — single pod + supervisor admission + per-worker heap cap | Accepted |
| [0073](0073-tenant-branded-principal-extended-error-taxonomy.md) | Tenant as first-class branded principal + extended per-tenant error taxonomy | Accepted |
| [0074](0074-per-tenant-hitl-queue-depth-enforcement.md) | Per-tenant HITL queue-depth enforcement via a durable active-run index SET | Accepted |
| [0075](0075-composite-checkpoint-node-key-encoding-with-canonical-folding.md) | Composite checkpoint node-key encoding with canonical folding | Accepted (amended 2026-08-14, 2026-08-20; file-only rollout closed 2026-09-06 by 0085) |
| [0076](0076-on-disk-layout-programjournal-parity-with-the-digest-filename-adaptation.md) | On-disk layout — ProgramJournal parity with the digest-filename adaptation | Accepted |
| [0077](0077-resume-agreement-proof-log-authoritative-checkpoint-may-lag.md) | Resume agreement proof — log authoritative, checkpoint may lag | Accepted |
| [0078](0078-journal-single-writer-contract-and-append-serialization.md) | Journal single-writer contract and append serialization | Accepted |
| [0079](0079-file-freshness-index-digest-addressed-latest-write-files-with-lazy-ttl-parity.md) | File FreshnessIndex — digest-addressed latest-write files with lazy TTL parity | Accepted |
| [0080](0080-failure-surface-result-everywhere-the-port-allows-typed-throwing-inside-the-joblike-shell.md) | Failure surface — Result everywhere the port allows; typed throwing inside the JobLike shell | Accepted |
| [0081](0081-prompt-caching-as-a-declared-policy.md) | Prompt caching as a declared policy, not a placement API | Accepted |
| [0082](0082-budgets-are-denominated-in-spend-not-tokens.md) | Budgets are denominated in spend, and an unpriced model fails closed | Accepted |
| [0083](0083-spend-durability-lives-in-a-ledger-port.md) | Spend durability lives in a ledger port; Redis uses one strict non-replayed hash transaction | Accepted |
| [0084](0084-ci-runs-the-runtime-production-ships.md) | CI runs the exact Bun that production ships | Accepted |
| [0085](0085-composite-checkpoint-addressing-is-port-contract-on-every-backend.md) | Composite checkpoint addressing is port contract on every backend | Accepted |
| [0086](0086-root-owned-mapped-child-execution.md) | Root-owned mapped child execution | Accepted (merged in PR #46; sequential fan amended by 0090, concurrent fan scheduling) |
| [0087](0087-streaming-xlsx-reader-with-central-directory-random-access-and-exact-sheetjs-semantics.md) | Streaming xlsx reader with central-directory random access and exact SheetJS semantics | Accepted |
| [0088](0088-runtime-dependencies-fflate-and-saxes-sheetjs-exceljs-and-jszip-become-dev-only.md) | Runtime dependencies fflate and saxes; SheetJS, ExcelJS and JSZip become dev-only | Accepted |
| [0089](0089-release-flow-lockstep-0-6-0-local-links-during-development-user-gated-tags.md) | Release flow: lockstep 0.6.0, local links during development, user-gated tags | Accepted |
| [0090](0090-concurrent-fan-scheduling-and-whole-fan-projection.md) | Concurrent fan scheduling and whole-fan projection | Accepted (F1 PR-D1) |
| [0091](0091-node-checkpoints-proved-exact-by-one-allocation-free-walk.md) | Node checkpoints are proved exact by one allocation-free walk | Accepted |
| [0092](0092-lock-release-leaves-the-lock-path-in-one-rename.md) | Lock release leaves the lock path in one rename | Accepted (amends 0078) |
| [0093](0093-per-agent-entra-identity.md) | Per-agent Entra identity — one capability-facing contract, two identity adapters (`agent-id`, `app-registration`), explicit model in configuration | Accepted (supersedes [0055](0055-one-entra-app-per-trust-boundary.md)) |
| [0094](0094-per-capability-authority-mode-no-user-exchange.md) | Per-capability authority mode (`app` or `delegated`) in one catalog with no default; no user token exchange | Accepted (partially supersedes [0056](0056-fic-variant-a-per-agent-client.md) and [0058](0058-two-path-inbound-host-auth.md)) |
| [0095](0095-delegated-continuation-run-bound-custody.md) | Delegated continuation — eager establishment at admission, write-once Redis-held run-bound custody | Accepted |
| [0096](0096-durable-park-on-caller-classified-node-failure.md) | Durable park on a caller-classified node failure — the vendor-neutral framework park seam for re-authorization | Accepted (amended 2026-12-14, #77) |
| [0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md) | Run-bound authority replaces the process-global subject-token side channel | Accepted (partially supersedes [0053](0053-per-invocation-capability-axis.md) and [0054](0054-capability-broker-port-passthrough.md)) |
| [0098](0098-every-realm-mint-requests-entra-exchange-capability-and-the-assertion-is-inspected-before-entra-egress.md) | Realm mint requests `entra-exchange <capability>`; the assertion is inspected before Entra egress | Accepted (amends [0057](0057-keycloak-optional-scopes-mirror-permissions.md)) |
| [0099](0099-two-pass-run-start-admission-a-pure-static-pass-verification-only-on-demand-a-pure-completion-pass.md) | Two-pass run-start admission — pure static pass, verification only on demand, pure completion pass | Accepted |
| [0100](0100-inbound-delegated-token-contract-and-identity-binding.md) | Inbound delegated-token contract and identity binding | Accepted |
| [0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md) | Capability failure taxonomy extended with `authority-unavailable` | Accepted (amends [0059](0059-capability-failure-taxonomy.md)) |
| [0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md) | Approval is recorded with its decision in one write and lends no authority | Accepted |
| [0103](0103-doc-truth-is-checked-not-promised.md) | Doc truth is checked, not promised | Accepted |
| [0104](0104-new-ports-live-in-domain-port-flagged-convention-conflict.md) | New identity ports are owned by `packages/host/src/domain/` (flagged convention conflict) | Accepted |
| [0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md) | A resume slice fails closed when the admitted authority drifted from the boot catalog | Accepted |
| [0106](0106-a-delegated-capability-requests-exactly-the-permissions-its-catalog-entry-names.md) | A delegated capability requests exactly the permissions its catalog entry names | Accepted |
| [0107](0107-unattended-runs-act-under-app-authority-and-delegation-is-never-standing.md) | Unattended runs act under app authority; delegation is never standing | Accepted |
| [0108](0108-a-deployment-sets-a-capabilitys-authority-mode-by-configuration-never-its-existence.md) | A deployment sets a capability's authority mode by configuration, never its existence | Accepted |
| [0109](0109-a-delegating-agent-is-onboarded-by-one-command-that-makes-entra-match-the-host-configuration.md) | A delegating agent is onboarded by one command that makes Entra match the host configuration | Accepted |
| [0110](0110-a-browser-starts-a-delegated-run-with-the-users-entra-token-acquired-silently.md) | A browser starts a delegated run with the user's Entra token, acquired silently | Accepted |
| [0111](0111-a-conditional-access-claims-challenge-reaches-the-client-parsed-and-bounded.md) | A Conditional Access claims challenge reaches the client, parsed and bounded | Accepted |
| [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md) | A run's failure tells its caller only what its class allows; a DAG rejects a request with `request-rejected` | Accepted |
| [0113](0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md) | The team-token store keys its digests under a host keyring, per tenant, and migrates old records on use | Accepted |
| [0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) | The identity contracts hold their brands, vocabularies and inputs by type and lint, not convention | Accepted |
| [0115](0115-the-host-composes-its-observability-backends-from-configuration.md) | The host composes its observability backends from configuration | Accepted |
| [0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md) | One behaviour manifest decides what a changed DAG may resume | Accepted |
| [0117](0117-an-edge-is-checked-against-both-schemas-before-the-first-run.md) | An edge is checked against both schemas before the first run | Accepted |
| [0118](0118-an-effect-says-what-happens-when-it-runs-twice.md) | An effect says what happens when it runs twice | Accepted (amended by 0140) |
| [0119](0119-a-dag-is-tested-by-killing-it-at-every-durable-write.md) | A DAG is tested by killing it at every durable write | Accepted |
| [0120](0120-a-dag-version-is-compared-with-the-deployed-one-before-the-deploy.md) | A DAG version is compared with the deployed one before the deploy | Accepted (amended by 0143) |
| [0121](0121-a-recorded-run-is-replayed-asking-only-the-models-that-changed.md) | A recorded run is replayed, asking only the models that changed | Accepted |
| [0122](0122-the-host-wires-postgres-from-one-url.md) | The host wires Postgres from one URL, and its DAGs share the role | Accepted |
| [0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md) | A reviewer can read the whole output they approve | Accepted |
| [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md) | A reviewer signs in on a page the host serves | Accepted |
| [0125](0125-bullmq-6-and-cron-parser-5.md) | BullMQ 6 and cron-parser 5, with the schedules read as before | Accepted |
| [0126](0126-the-host-stores-no-node-output-that-nothing-reads.md) | The host stores no node output that nothing reads | Accepted (amends 0083, 0086, 0091) |
| [0127](0127-the-bot-signs-in-with-a-certificate.md) | The bot signs in with a certificate | Accepted |
| [0128](0128-entra-groups-decide-who-approves-in-teams.md) | Entra groups decide who approves in Teams | Accepted |
| [0129](0129-a-refused-audit-write-is-counted.md) | A refused audit write is counted | Accepted |
| [0130](0130-the-framework-api-says-what-it-relies-on.md) | The framework API says what it relies on | Accepted |
| [0131](0131-the-owner-team-hears-of-a-run-that-failed-after-review.md) | The owner team hears of a run that failed after review | Accepted |
| [0132](0132-a-teams-click-finds-its-tenant-by-the-bot.md) | A Teams click finds its tenant by the bot it is for | Accepted |
| [0133](0133-turning-delegation-off-never-stops-the-host-from-starting.md) | Turning delegation off never stops the host from starting | Accepted |
| [0134](0134-a-stopping-host-hands-its-running-runs-over.md) | A stopping host hands its running runs over | Accepted |
| [0135](0135-a-tenants-worker-lives-as-long-as-its-runs-need-it.md) | A tenant's worker lives as long as its runs need it | Accepted |
| [0136](0136-one-gate-decides-what-text-a-trace-may-carry.md) | One gate decides what text a trace may carry | Accepted |
| [0137](0137-a-review-nobody-decides-ends-its-run.md) | A review nobody decides ends its run, and says so | Accepted |
| [0138](0138-reviews-in-telegram-by-long-polling.md) | Reviews in Telegram, received by long polling | Accepted |
| [0139](0139-every-decision-names-the-review-it-was-made-on.md) | Every decision names the review it was made on | Accepted |
| [0140](0140-a-tool-says-what-happens-when-it-runs-twice.md) | A tool that a model calls says what happens when it runs twice | Accepted (amends 0012, 0118) |
| [0141](0141-claude-is-held-to-the-schema-by-the-output-format.md) | Claude is held to the schema by the output format, not by a forced tool | Accepted |
| [0142](0142-another-app-can-show-the-reviews.md) | Another app can show the reviews | Accepted |
| [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md) | A run may continue past a schema it no longer reads | Accepted (amends 0116, 0120) |
| [0144](0144-a-review-gate-can-have-its-own-deadline.md) | A review gate can have its own deadline | Accepted |
| [0145](0145-a-tenant-worker-keeps-its-queue-and-keys-in-its-own-keyspace.md) | A tenant worker keeps its queue and keys in its own keyspace | Accepted |
| [0146](0146-adapters-fail-closed-at-their-io-edges.md) | Adapters fail closed at their I/O edges, and logs carry no untrusted payload | Accepted |
| [0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md) | A run can be withdrawn, and a decision says who acted and why it was rejected | Accepted |
| [0148](0148-a-dag-says-what-the-reviewer-reads.md) | A DAG says what the reviewer reads, and the review keeps that text | Accepted |
| [0149](0149-host-dx-wire-contract-ceremony-free-boot-and-widened-enums.md) | A host boots without ceremony, exports its wire contract, and survives a widened enum | Accepted |
| [0150](0150-runtime-parity-admission-transactions-standalone-packages-and-multi-tenant-users.md) | Runtime parity — HITL admission, pg transactions, read-only edits, standalone adapters, and multi-tenant users | Accepted |
| [0151](0151-exhaustive-router-mode.md) | Exhaustive router mode — every enum value has a case, no default | Accepted |
| [0152](0152-sheetjs-test-oracle-is-the-patched-cdn-release.md) | The SheetJS test oracle is the patched 0.19.3 CDN release | Accepted |
| [0153](0153-recorded-event-envelopes-are-runtime-branded.md) | RecordedEvent envelopes are runtime-branded | Accepted |

## Conventions

- **Number** is assigned at merge time, not at draft time. Drafts in `docs/plans/**` that propose an ADR number may collide with concurrent work; the actual ADR number is whatever's next free when it lands.
- **Status** values: `Proposed`, `Accepted`, `Superseded by ADR NNNN`, and for a record whose subject was deleted rather than replaced, `Superseded (<what> removed)` (the subject is gone but part of the decision stands elsewhere; the ADR's Status line says which part) or `Retired (<what> removed)` (nothing of it stands). Each of the last two keeps a dated Status line naming what was removed. Never `Rejected` (rejected ideas live in plan docs, not as ADRs).
- **Related** lists adjacent or amending ADRs; **Supersedes** lists ADRs this one replaces; **Superseded by** lists the inverse.
- Code that depends on an ADR's decision should cite it inline with `// ADR NNNN: <one-line reason>`.
- When a decision is reversed or significantly amended, write a new ADR rather than editing the old one — the historical record is the value.

## Numbering integrity

Verified 2027-01-02: all 153 ADRs present (0001–0153), contiguous, no gaps, no duplicates, and every ADR has an index row. ADR-0115 supersedes 0050 and amends 0043 and 0048. ADR-0114 amends 0094, 0095, 0097, 0099, 0101 and 0102. ADR-0113 supersedes the token-store paragraph of 0112. (0111 shipped without an index row; added here alongside 0112.) ADR-0086 merged in PR #46; its presence does not certify deployment or npm publication. (0081 shipped with F4 without an index row; added here alongside 0082.) 0002 and 0007 are correctly marked `Superseded by 0021`. Cross-references (`git grep "ADR 00"`) all resolve. ADRs 0030–0043 cover `@fuguejs/host` architectural decisions (state machines, registry, git adapter, HTTP server, error handling, concurrency, circuit breaker, config, tracing). ADRs 0044–0050 cover multi-backend observability / Azure AI Foundry (thin exporter factories, composite exporter fault isolation, Foundry SDKs, domain events, native eval path, backend selection). ADRs 0051–0059 cover the capability registry + identity-scoped capabilities (extensible registry, document-source capability, per-invocation `mintFor` axis, `CapabilityBroker` port, Entra/Keycloak app and FIC topology, optional-scope mirroring, two-path inbound auth, failure taxonomy). ADR 0060 covers durable HITL suspend/resume. ADR 0061 covers per-team DAG image scoping (shared monorepo, one image per team; amends 0041's discovery to be depth-agnostic). ADRs 0062–0063 cover team-security wiring (team modeling via realm roles with role name == team name; defensive `teams`-claim parse in the pure host validator, no Zod). ADRs 0064–0074 cover the multi-tenant single-host runtime (supervisor + process-per-tenant workers over HTTP-over-UDS, thin-init supervisor re-adoption via a Redis worker-registry, per-tenant Redis ACL isolation, Redis-backed tenant registry, per-tenant spawn-time secrets behind a `SecretsSource` port, worker lifecycle with lazy spawn / idle-evict / eager-pin, crash policy, single-pod resource enforcement, the tenant branded principal + extended error taxonomy, and per-tenant HITL queue-depth enforcement via a durable active-run index SET). ADRs 0075–0080 cover the file-backed durable runtime (composite node keys, on-disk journal layout, log-authoritative resume, serialized appends, digest-addressed freshness, and typed failure surfaces). ADRs 0081–0083 cover LLM economics: prompt caching as a declared policy, the per-run budget it forced to be denominated in spend rather than tokens, and the ledger that makes that spend survive a park/resume. ADR 0084 pins CI's Bun to the Dockerfile's, after the suite was found green on 1.4.2 while four fail-closed paths were broken on the 1.2.23 that production shipped. ADR 0085 completes 0075's rollout, making composite checkpoint addressing port contract on every backend — F1 fan-out's durable precondition. ADR 0086 records root-owned mapped child execution: immutable descriptors, original authority/resource retention, durable parent-epoch completion identity and scoped child output addresses; root lifecycle and unsupported child semantics remain explicit. ADR 0091 makes the FR-009 write pre-scan allocation-free and proves a node checkpoint exact in the same walk, instead of parsing the bytes back. ADR 0092 makes lock release leave the lock path in one rename, closing a release/birth race that let two processes hold the lock.

ADRs 0087–0089 cover the streaming xlsx reader, its runtime dependencies and the lockstep release flow. ADR 0090 records concurrent fan scheduling and whole-fan budget projection (F1 PR-D1), amending 0086's sequential fan; it was drafted as 0087 on its branch and renumbered when `main` assigned 0087–0089 first.

ADR 0090 records:

- bounded child concurrency (`childConcurrency`, capped host-wide by `FAN_CHILD_CONCURRENCY_MAX`);
- a pure LC-1 scheduler;
- probe-then-project whole-fan budget admission, with the FR-018 overshoot bounds;
- the drain, and the typed `fan-budget-refused` and `fan-child-failed` errors;
- the per-epoch refusal seed under a new `fan-seed` composite namespace, with no grammar change.

ADRs 0093–0105 cover the agent identity redesign (2026-12-02):

- per-agent Entra identity ([0093](0093-per-agent-entra-identity.md), superseding [0055](0055-one-entra-app-per-trust-boundary.md)'s single `fugue-agents` app);
- per-capability authority mode with no user token exchange ([0094](0094-per-capability-authority-mode-no-user-exchange.md), partially superseding [0056](0056-fic-variant-a-per-agent-client.md) and [0058](0058-two-path-inbound-host-auth.md); each of those carries a successor pointer under its Status naming what is superseded and what stands);
- delegated continuation through run-bound custody ([0095](0095-delegated-continuation-run-bound-custody.md)) and the framework park seam it re-authorizes through ([0096](0096-durable-park-on-caller-classified-node-failure.md));
- run-bound authority ([0097](0097-run-bound-authority-replaces-the-process-global-subject-token-side-channel.md), partially superseding the host broker of [0053](0053-per-invocation-capability-axis.md) and [0054](0054-capability-broker-port-passthrough.md)), the realm mint with `entra-exchange` ([0098](0098-every-realm-mint-requests-entra-exchange-capability-and-the-assertion-is-inspected-before-entra-egress.md), amending [0057](0057-keycloak-optional-scopes-mirror-permissions.md)), two-pass run-start admission ([0099](0099-two-pass-run-start-admission-a-pure-static-pass-verification-only-on-demand-a-pure-completion-pass.md)) and the inbound delegated-token contract ([0100](0100-inbound-delegated-token-contract-and-identity-binding.md));
- `authority-unavailable` ([0101](0101-extend-the-capability-failure-taxonomy-with-authority-unavailable.md), amending [0059](0059-capability-failure-taxonomy.md)), the approval record ([0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md)), doc truth checked by `scripts/check-identity-docs.ts` ([0103](0103-doc-truth-is-checked-not-promised.md)), identity ports in `packages/host/src/domain/port/` ([0104](0104-new-ports-live-in-domain-port-flagged-convention-conflict.md)), and resume-time authority drift ([0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md)).

ADR [0106](0106-a-delegated-capability-requests-exactly-the-permissions-its-catalog-entry-names.md) (2026-12-06, issue #80 item 3) narrows every delegated credential to the permissions its catalog entry names, in place of `<resource>/.default`. It amends the on-behalf-of and refresh requests of [0095](0095-delegated-continuation-run-bound-custody.md) and adds `permissions-changed` to the drift of [0105](0105-a-resume-slice-fails-closed-when-the-admitted-authority-drifted-from-the-boot-catalog.md).
ADR [0107](0107-unattended-runs-act-under-app-authority-and-delegation-is-never-standing.md) (2026-12-06, issue #80 item 7) rules out standing delegation: a run without a human initiator acts under app authority, and delegated custody never outlives the run a user started.
ADR [0108](0108-a-deployment-sets-a-capabilitys-authority-mode-by-configuration-never-its-existence.md) (2026-12-06, issue #80 item 4) lets a deployment set a catalog capability's mode and permissions with `CAPABILITY_AUTHORITY`, never add a capability or change its resource; it amends [0094](0094-per-capability-authority-mode-no-user-exchange.md).
ADR [0109](0109-a-delegating-agent-is-onboarded-by-one-command-that-makes-entra-match-the-host-configuration.md) (2026-12-06, issue #80 item 2) bounds each built-in capability's delegated permissions (`DELEGABLE_PERMISSIONS`) and makes onboarding a delegating agent one command, `fugue-onboard-agent`, which makes Entra hold exactly what the host configuration delegates.
ADR [0110](0110-a-browser-starts-a-delegated-run-with-the-users-entra-token-acquired-silently.md) (2026-12-07, issue #80 item 1) gives browser frontends `@fuguejs/delegation-client`. Under a realm that brokers Entra, MSAL gets each agent's user token silently from the brokered session, and the awaiting-re-authorization block names the tenant and scope a client needs.
ADR [0111](0111-a-conditional-access-claims-challenge-reaches-the-client-parsed-and-bounded.md) (2026-12-07, issue #80 item 5) carries Entra's Conditional Access claims challenge to the client, parsed and bounded (`parseClaimsChallenge`), on a refused delegated grant: in the run start's or re-authorization's refusal and in the parked run's block. The client asks once for a token carrying it.
ADR [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md) (2026-12-07, issue #59) adds the `request-rejected` kind, which the host answers 422 with the DAG author's message, and makes every framework-error class declare what its caller may read: a 500 or 503 answers a generic message and logs its detail under the run id. The supervisor reads the same disclosure, and every response carries `Cache-Control: no-store`.
ADR [0113](0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md) (2026-12-07, issue #92) keys the team-token store's digests under `FUGUE_TOKEN_STORE_KEYS`, an HMAC-SHA256 per tenant (HKDF), with the store owning the scheme behind its port. SHA-256 records are read while `FUGUE_TOKEN_STORE_LEGACY_READ` holds and moved to the active digest on their token's next use, in one guarded transaction; a boot census reports what is left. Supersedes the token-store paragraph of 0112.
ADR [0114](0114-the-identity-contracts-hold-their-brands-vocabularies-and-inputs-by-type-and-lint.md) (2026-12-08, issue #73) records the contract revision of CT-1, CT-2 and CT-3: every contract brand has one builder and a lint rule refuses any other cast; the keyring carries its active key; the unwired Keycloak leg names exactly what is missing; an unopenable custody record answers `custody-unopenable`; a federation rejection carries its AADSTS code for the operator, never the caller. Roll forward, not back.
ADR [0115](0115-the-host-composes-its-observability-backends-from-configuration.md) (2026-12-17) has the host select its trace backends from `OBSERVABILITY_TRACE_BACKENDS` (MLflow, Azure AI Foundry, or both), planned fail-closed by a pure function and drained on shutdown, with Foundry's run summaries and metrics under the spans' own service name. It fixes the `ratio` policy to decide once per run and `TracingHandle.shutdown()` to release the OTel globals. Supersedes 0050.
ADR [0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md) (2026-12-21, issue #106) stores a per-node behaviour manifest with each checkpoint. A resume is refused when a schema, gate, edge, read or written resource, confidence mode, or a map's `widthFrom` or `childOutputSchema` changed, naming the node and field, and continues with a record when a model, prompt or tool changed. The Response Cache key uses the same description.
ADR [0117](0117-an-edge-is-checked-against-both-schemas-before-the-first-run.md) (2026-12-22, issue #107) compares each edge's output schema with the input schema it arrives at, from the Zod definitions. `defineDag` throws when every value is refused; `fugue lint` also reports when only some are, and counts the edges only a parse can decide.
ADR [0118](0118-an-effect-says-what-happens-when-it-runs-twice.md) (2026-12-22, issue #108) requires every effect to declare an idempotency key or why a repeat is harmless, and gives the node the key, scoped to tenant, DAG, node and map item.
ADR [0119](0119-a-dag-is-tested-by-killing-it-at-every-durable-write.md) (2026-12-22) adds `crashMatrix` to the testing subpath: it kills a run before and after each durable write, resumes it, and reports what the DAG does not survive.
ADR [0120](0120-a-dag-version-is-compared-with-the-deployed-one-before-the-deploy.md) (2026-12-22) adds `fugue snapshot` and `fugue diff`: before a deploy, they say which parked runs the new version refuses, with the check a resume uses, and which LLM nodes lose their cached answers.
ADR [0121](0121-a-recorded-run-is-replayed-asking-only-the-models-that-changed.md) (2026-12-22) adds `replayRun` to the testing subpath: it runs a changed DAG on a completed run's checkpoint, asks a model only where its settings, prompt or input changed, and answers everything else outside from the recording.

ADR [0122](0122-the-host-wires-postgres-from-one-url.md) (2026-12-22) registers `@fuguejs/pg` as the host's `db` capability from `POSTGRES_URL`. It is the host's first capability that can write to a database, and every DAG on a host shares its role.

ADR [0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md) (2026-12-23) adds `GET /runs/:runId/review`: whoever may decide a human gate can read the whole output first, audited. A card shows only its first 4,000 characters.

ADR [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md) (2026-12-23) adds the page a card links to: the reviewer signs in at the realm, reads the whole output and approves or rejects. The browser holds the token; the host keeps no session.

ADR [0125](0125-bullmq-6-and-cron-parser-5.md) (2026-12-24) moves to BullMQ 6 and `cron-parser` 5. Jobs written by BullMQ 5 finish on 6 and the reverse, and schedules keep their times but for the few the ADR lists.

ADR [0126](0126-the-host-stores-no-node-output-that-nothing-reads.md) (2026-12-25) stops the host writing every node output to Redis, where nothing read it. Outputs are proved exact where a run is restored from, and a human-review run renews its spend record with each checkpoint. Amends [0083](0083-spend-durability-lives-in-a-ledger-port.md), [0086](0086-root-owned-mapped-child-execution.md) and [0091](0091-node-checkpoints-proved-exact-by-one-allocation-free-walk.md).

ADR [0127](0127-the-bot-signs-in-with-a-certificate.md) (2026-12-26) lets the Teams bot sign in with a certificate in place of its client secret. The key stays on the host, the file is read at every sign-in, and an unusable one refuses the boot.

ADR [0128](0128-entra-groups-decide-who-approves-in-teams.md) (2026-12-26) lets Entra groups decide who may approve in Teams, asked of Microsoft Graph at every click, in place of a list in the configuration. When Graph cannot answer, nothing is decided.

ADR [0129](0129-a-refused-audit-write-is-counted.md) (2026-12-26) counts every audit write the log refuses, degrades `/health` until the process restarts, and prints one line to stderr to alert on.

ADR [0130](0130-the-framework-api-says-what-it-relies-on.md) (2026-12-26) moves six rules of the framework API into its types and defaults: what a run may park on, the order of authority changes, the kernel's dedup key, typed ordinal errors, a pause needs a job, and a resume keeps its run id.

ADR [0131](0131-the-owner-team-hears-of-a-run-that-failed-after-review.md) (2026-12-28) tells the owner team, in the channel that got the review card, when a run fails after it went to review. A rejected run now polls with the reviewer's reason. Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md).

ADR [0132](0132-a-teams-click-finds-its-tenant-by-the-bot.md) (2026-12-28) lets Approve and Reject in Teams work on a multi-tenant host: the supervisor verifies Microsoft's token and forwards the click to the tenant registered with that bot. Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0068](0068-tenant-registry-redis-pubsub-fail-closed.md).

A stale `## ADR 0020` heading exists in `docs/plans/2026-05-10-typed-tool-names.md` — that plan is still draft and proposed claiming slot 0020 before slot 0020 was assigned to `0020-ontrace-vs-run-end-ordering.md`. The plan must renumber its proposal when it leaves draft; the ADR itself is unaffected.

ADR [0133](0133-turning-delegation-off-never-stops-the-host-from-starting.md) (2026-12-29) lets a host start when delegation is turned off while a capability is marked delegated, so the runbook's emergency steps work, and parks a waiting run for re-authorization when its agent's Entra identity changed. Amends [0108](0108-a-deployment-sets-a-capabilitys-authority-mode-by-configuration-never-its-existence.md).

ADR [0134](0134-a-stopping-host-hands-its-running-runs-over.md) (2026-12-29) makes a stopping host hand a run that outlasts `DRAIN_TIMEOUT_MS` to the next host at once, and stops reconciliation from waking runs that a worker already holds. Amends [0060](0060-hitl-suspend-resume-primitive.md).

ADR [0135](0135-a-tenants-worker-lives-as-long-as-its-runs-need-it.md) (2026-12-29) makes the supervisor keep a tenant's worker while a durable run has something to do, and start one for such a run, or for an eager pin, without a request. Amends [0070](0070-worker-lifecycle-lazy-spawn-idle-evict-eager-pin.md).

ADR [0136](0136-one-gate-decides-what-text-a-trace-may-carry.md) (2026-12-29) puts one content gate in front of every trace exporter, so `TRACE_CONTENT` also covers tool calls, error messages, guardrail warnings and judge reasoning. Amends [0115](0115-the-host-composes-its-observability-backends-from-configuration.md).

ADR [0137](0137-a-review-nobody-decides-ends-its-run.md) (2026-12-30) ends a run whose review nobody decided within `HITL_RUN_TTL_SEC` and tells its owner team, where the run used to disappear. Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0131](0131-the-owner-team-hears-of-a-run-that-failed-after-review.md).

ADR [0138](0138-reviews-in-telegram-by-long-polling.md) (2026-12-30) lets a host ask for its reviews in a Telegram chat and take Approve and Reject there, fetching the presses itself so that it needs no public address. Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md).

ADR [0139](0139-every-decision-names-the-review-it-was-made-on.md) (2026-12-30) makes a Teams card and the review page name the review they show, so a decision made on an output does not count for a later one at the same gate. Amends [0060](0060-hitl-suspend-resume-primitive.md), [0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md) and [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md).

ADR [0140](0140-a-tool-says-what-happens-when-it-runs-twice.md) (2026-12-30, issue #70) requires every tool that a model calls to say what it does outside, gives it an idempotency key, and keeps the answers of a node whose tools act out of the Response Cache. Amends [0012](0012-tool-call-surface.md) and [0118](0118-an-effect-says-what-happens-when-it-runs-twice.md).

ADR [0141](0141-claude-is-held-to-the-schema-by-the-output-format.md) (2026-12-30) asks Claude for a structured answer with the API's output format instead of a forced tool, which current models refuse, and states the schema in the prompt where the format cannot express it. Amends [0012](0012-tool-call-surface.md).

ADR [0142](0142-another-app-can-show-the-reviews.md) (2026-12-30) lists the open reviews at `GET /reviews` and lets a host leave showing them to another app, which asks for them, so a chat bot that another program already reads can be used. Amends [0060](0060-hitl-suspend-resume-primitive.md) and [0138](0138-reviews-in-telegram-by-long-polling.md).

ADR [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md) (2026-12-31) lets a parked run continue across a changed schema once nothing it still has to run reads what the schema describes, and keeps a reroute from having the old output read. Amends [0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md) and [0120](0120-a-dag-version-is-compared-with-the-deployed-one-before-the-deploy.md).

ADR [0144](0144-a-review-gate-can-have-its-own-deadline.md) (2026-12-31) lets a human-review gate say how long it can be decided. The host ends the run at the gate's deadline or its own, whichever comes first, and says the moment everywhere a review is shown. Amends [0137](0137-a-review-nobody-decides-ends-its-run.md).

ADR [0145](0145-a-tenant-worker-keeps-its-queue-and-keys-in-its-own-keyspace.md) (2027-01-01, issue #229) gives a tenant worker its HITL wakeup queue inside `fugue:<tenant>:*`, lets deregistration purge the legacy BullMQ queue too, and stops a worker inheriting the supervisor's admin token, Redis credential, master HMAC key or master token-store keyring. Amends [0067](0067-per-tenant-redis-acl-isolation.md) and [0134](0134-a-stopping-host-hands-its-running-runs-over.md).

ADR [0146](0146-adapters-fail-closed-at-their-io-edges.md) (2027-01-02, issue #236) closes the path/symlink, SSRF/redirect, 5xx-disclosure, log-leak and resource-bound holes found in the adapter edges: prompt names are confined before any read, fs confinement checks realpath, `ctx.http` refuses unlisted/private hosts and all redirects with a 30 s deadline, Graph follows only public HTTPS `/content` redirects and bounds `@odata.nextLink` to 20 same-base pages, every credential-bearing egress refuses redirects with a timeout, the admin/manifest 5xx surfaces and operator logs drop untrusted text, Oracle bounds queries and drains its pool, the document memo is an LRU with caller-isolated aborts, and xlsx caps entries at 64 MiB with streamed shared strings. Amends [0034](0034-raw-git-via-bun-spawn.md), [0051](0051-extensible-capability-registry.md), [0060](0060-hitl-suspend-resume-primitive.md), [0087](0087-streaming-xlsx-reader-with-central-directory-random-access-and-exact-sheetjs-semantics.md), [0088](0088-runtime-dependencies-fflate-and-saxes-sheetjs-exceljs-and-jszip-become-dev-only.md), [0110](0110-a-browser-starts-a-delegated-run-with-the-users-entra-token-acquired-silently.md), [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md) and [0136](0136-one-gate-decides-what-text-a-trace-may-carry.md).

ADR [0147](0147-a-run-can-be-withdrawn-and-a-decision-says-who-acted.md) (2027-01-02, issue #237) lets a run be withdrawn through `POST /runs/:runId/cancel` with the terminal `cancelled` status and its card closed, makes a rejection reason optional and structured beside `endedAtMs` on the run poll, carries an optional `actedBy` attribution beside the authenticated approver without lending authority, and pipelines the per-run reads of `GET /reviews` and reconciliation. Amends [0060](0060-hitl-suspend-resume-primitive.md), [0074](0074-per-tenant-hitl-queue-depth-enforcement.md), [0102](0102-approval-is-recorded-with-its-decision-in-one-write-and-lends-no-authority.md), [0112](0112-a-runs-failure-tells-its-caller-only-what-its-class-allows.md), [0131](0131-the-owner-team-hears-of-a-run-that-failed-after-review.md) and [0142](0142-another-app-can-show-the-reviews.md).

ADR [0148](0148-a-dag-says-what-the-reviewer-reads.md) (2027-01-02, issue #228) lets a human-review gate declare a pure `show` from its output to the text a reviewer reads. The text is made once when the gate parks and stored with the review's opening, so every transport, the review page and `GET /runs/:runId/review` show the same words even after a deploy changes `show`; the whole output stays reachable, a throwing `show` falls back to JSON, and long text is cut for the card with a note rather than refusing to park. Amends [0060](0060-hitl-suspend-resume-primitive.md), [0123](0123-a-reviewer-can-read-the-whole-output-they-approve.md) and [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md).

ADR [0149](0149-host-dx-wire-contract-ceremony-free-boot-and-widened-enums.md) (2027-01-02, issue #238) records the host DX decisions: `@fuguejs/host/wire` exports the run, review, decision and cancel schemas, paths and a parsing client; `fugue-host` replaces the `host` bin; `DAGS_LOCAL_PATH` no longer needs a git URL; `LLM_PROVIDER=none|stub` boots without keys; `fugue check` aggregates the DAG lint; every entrypoint refuses a caller `.env` unless `--env-file` or `--no-env-file` is passed; `TEAM_TOKENS_BOOTSTRAP` seeds raw or pre-hashed digests; and a pure enum widening (at the top level or nested) is recorded as `widening: "enum"` instead of refusing a resume. Amends [0113](0113-the-team-token-store-keys-its-digests-under-a-host-keyring.md), [0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md) and [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md).

ADR [0150](0150-runtime-parity-admission-transactions-standalone-packages-and-multi-tenant-users.md) (2027-01-02, issue #239) closes the runtime parity and packaging gaps: HITL slices pass the same concurrency and circuit-breaker admission as synchronous runs and defer instead of failing; `@fuguejs/pg` exposes pooled transactions and host Postgres boots lazily; `withHumanReview` can declare `readOnlyFields` that `approve-with-edit` refuses to change; `@fuguejs/oracle` drops its runtime framework dependency and gains read-only transactions, audit metadata and row caps; `@fuguejs/teams-bot` is extracted from the host; adapters expose type-only `/contract` entrypoints; and a multi-tenant supervisor serves the review page and routes signed-in users by run target, unique Keycloak client id or unique team, failing closed when ambiguous. Amends [0124](0124-a-reviewer-signs-in-on-a-page-the-host-serves.md).

ADR [0151](0151-exhaustive-router-mode.md) (2027-01-02, issue #257) adds an exhaustive mode to `defineRouter`: a `z.enum` classifier needs one case per enum value at the type level and at validation, no default is allowed, and no default edge is emitted; the validator waives else-totality only for nodes whose cases cover the enum. Amends [0015](0015-conditional-edges.md) and [0016](0016-structural-match-predicates.md).

ADR [0152](0152-sheetjs-test-oracle-is-the-patched-cdn-release.md) (2027-01-02, issue #260) moves the dev-only SheetJS oracle from 0.18.5 to the patched 0.19.3 CDN tarball, fixing GHSA-4r6h-8v6p-xvw6, and makes the streaming reader collapse decoded CRLF to LF on xlsx strings to match 0.19.3. The weekly audit keeps only the GHSA-5pgg ignore because 0.20.2's fix changes date semantics. Amends [0087](0087-streaming-xlsx-reader-with-central-directory-random-access-and-exact-sheetjs-semantics.md) and [0088](0088-runtime-dependencies-fflate-and-saxes-sheetjs-exceljs-and-jszip-become-dev-only.md).

ADR [0153](0153-recorded-event-envelopes-are-runtime-branded.md) (2027-01-02, issue #263) brands `RecordedEvent` nominally in types and with a module-private WeakSet at runtime: producers and reader seams mint envelopes via `recordedEvent`/`parseRecordedEvent`, `foldStep` unwraps only minted envelopes, and raw events shaped like an envelope reach the machine unchanged. The persisted JSON shape is unchanged, and `FRAMEWORK_VERSION` bumps to `"3"`. Amends [0008](0008-event-envelope-and-time.md) and [0017](0017-derive-deps-from-edges.md).
