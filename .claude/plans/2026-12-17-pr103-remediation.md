# PR #103 remediation — host observability

- **Branch:** `feat/host-observability` (stacked on `chore/remove-customer-summary`, PR #102)
- **Scope:** the 61 files the PR changes over its base, reviewed in two slices (`bun.lock` excluded from review as a generated lockfile):
  - `pr103-review-s1`: 38 files under `packages/` (framework + host)
  - `pr103-review-s2`: 23 files (docs, `examples/observability-smoke`, linter config, flake, root manifests)
- **Review run directories:** `.claude/reviews/review-and-fix-runs/pr103-review-s1`, `.claude/reviews/review-and-fix-runs/pr103-review-s2`
- **Policy publications:** `pr103-policy-s1`, `pr103-policy-s2` (both `standalone-disposition-published`)

## Criticals

None. Both slices: 0 surviving critical findings, 0 refuted critical findings. No Declared Repair Group, so the remediation's defect family is `not-required`.

## Advisory dispositions (DECLARED)

Slice 1: 40 advisories — 37 accepted, 2 deferred, 1 dismissed. Slice 2: 27 advisories — all accepted.

Deferred (slice 1):
- `architecture-tech-lead-4`, `code-simplifier-2` — `FoundryRunSummaryObserver` re-buffers what `BufferedObserver` already holds and duplicates its TTL/clock/safe-log machinery. Collapsing them changes `buffered.ts` and the exported observer's standalone contract: a framework deepening, recorded as a follow-up in ADR-0115.

Dismissed (slice 1):
- `type-design-analyzer-3` — `ObservabilityRuntime` as a tagged union would add a branch to every consumer; the untraced runtime is a legitimate instance of the same product.

Every other advisory is accepted and fixed (see the review findings for their texts). Grouped by what changed:

**Framework**
- Span-side and event-side run summaries now agree: a retry is a repeated `node:<id>` span / `node-start` (`retriesAmong`, `nodeSpanName`/`nodeIdOfSpanName`); span-side `nodeCount` counts nodes, not spans. Property test `span-event-summary-agreement.property.test.ts`. (s1 `architecture-tech-lead-1`)
- `initTracing` shutdown releases the OTel globals in `finally`, with a rejecting-shutdown test. (s1 `silent-failure-hunter-2`, `architecture-tech-lead-5`)
- `otelTracer`: a lost span (open/activate failure) warns once per cause, then debug; `createOtelTracer` for tests; tests for the activate-failure and recording-failure paths. (s1 `code-reviewer-2`, `silent-failure-hunter-1`, `pr-test-analyzer-6`)
- `FoundryRunSummaryObserver`: one forwarding point; private counters behind getters; accurate drop and sweep wording; trimmed docs; tests for per-event forwarding on all three buffer paths, cost omission, non-checkpoint skips and interleaved runs. (s1 `code-simplifier-1`, `-3`, `type-design-analyzer-5`, `comment-analyzer-4`, `-5`, `pr-test-analyzer-1`, `-2`)

**Host**
- The parsed `HostConfig` carries `observability: ObservabilityPlan`; `startHostObservability` and both entrypoints' refusal branches are gone; `withObservability` is the one lifecycle, and the runtime's shutdown is memoised. (s1 `architecture-tech-lead-2`, `-3`, `code-simplifier-9`, `pr-test-analyzer-7`)
- Blank `TRACE_SAMPLE_RATIO` reads as unset (1). (s1 `code-reviewer-1`, `pr-test-analyzer-4`)
- `OTEL_EXPORTER_OTLP_ENDPOINT` is reported as ignored, with a typed reason per ignored setting. (s1 `silent-failure-hunter-4`)
- Plan values stored trimmed; `nonBlank`; `nonEmptyString("0")`; single-pass target/issue partition. (s1 `pr-test-analyzer-5`, `type-design-analyzer-1`, `-2`, `code-simplifier-4`, `-5`)
- `BuiltTarget` is a union; one Entra credential per Foundry target, shared by exporter and sink; observer closes are separate shutdown steps; log messages the smoke reads are exported constants pinned by tests. (s1 `type-design-analyzer-4`, `code-simplifier-11`, `silent-failure-hunter-3`; s2 `architecture-tech-lead-4`)
- Application Insights sink: one `newClient(connectionString, options)` seam; `configureShimClient` holds the one cast and is tested directly; dangling banner and redundant test removed. (s1 `architecture-tech-lead-6`, `code-simplifier-7`, `-8`, `comment-analyzer-2`)
- `HOST_CONFIG_CHECKS` doc block back on its constant; `frameworkLoggerOver` doc accurate; `nonEmptyString` for the service name. (s1 `comment-analyzer-1`, `-3`, `code-simplifier-6`, `-10`)
- Shell tests: retried run kept at ratio 0 on both channels, throwing sink flush, drain-once, shared credential. (s1 `pr-test-analyzer-3`)

**Example and docs (slice 2, all accepted)** — typed `SmokeError` over the framework `Result`; `parseBackends`/`parseTimeoutSeconds`; distinct id brands and an `Expectation` value; single exit at the edge with per-backend budgets and a testable `until`; `run.sh` checks the logged backends, prints the host log on failure, stops only the MLflow it started, gates Foundry prerequisites on selection; doc and ADR wording fixes; ADR conventions define the removed-app statuses; ADR-0042 dated amendment. Deviation: instead of dropping `ts-pattern` from the example's allow list (`architecture-tech-lead-5`, `code-simplifier-6`), the example now uses and declares it (the repo linter requires `ts-pattern` over a plain `switch`), which also makes the grant accurate; `bun.lock` gained that one entry.

## Refuted-finding audit

None to audit.

## Validation (run before registration; the engine re-observes nothing here because no critical repair check is selected)

- `bun run typecheck` — clean
- `bun run lint` — no violations
- `bun run check:docs` — all links resolve
- `bun install --frozen-lockfile` — no changes
- framework `bun test` — 4670 ran, 0 fail
- host `bun test` — 6051 ran, 5967 pass, 0 fail
- `examples/observability-smoke` `bun test` — 27 pass, 0 fail

## Remediation

One registered remediation against source `pr103-review-s1` with `defectFamily: not-required`; the slice-2 files and the support files outside slice 1 are named in `supportPaths`.
