# PR #103 remediation, round 2 — whole-PR review

- **Branch:** `feat/host-observability`; **scope:** every file the PR changes over `chore/remove-customer-summary` (82 files, `bun.lock` and plan files excluded), in three slices:
  `pr103-r2-fw` (28 framework files), `pr103-r2-host` (31 host files), `pr103-r2-rest` (23 docs/example/config files).
- **Policy publications:** `pr103-r2-policy-fw` (corrected by `pr103-r2-policy-fw-2`), `pr103-r2-policy-host`, `pr103-r2-policy-rest`.

## Criticals
None in any slice; none refuted. Defect family `not-required`.

## Advisories (DECLARED): 66 — 57 accepted, 6 deferred, 3 dismissed

Deferred (recorded in ADR-0115 as follow-ups):
- fw `architecture-tech-lead-2`, `code-simplifier-3` — the observer's duplicate run buffer (framework deepening of `buffered.ts`).
- host `architecture-tech-lead-1`, `type-design-analyzer-4` — deciding the plan once and narrowing `HostConfig` to it (touches every config consumer).
- host `silent-failure-hunter-1`, `architecture-tech-lead-2` — a bounded drain on crash and one shared teardown bracket (`lifecycle/signals.ts`, outside the PR).

Dismissed:
- fw `type-design-analyzer-4` (correction revision) — a required `LlmClient.provider` breaks every test double and third-party client, none of which has a `GenAiProvider` value.
- host `type-design-analyzer-2` — `ObservabilityRuntime` union (same decision as round 1).
- rest `code-simplifier-4` — the reviewer recommended no move.

Accepted and fixed:
- **Framework:** status set before exception recording; warning on a run-end with no buffer; one `genAiProviderAttributes` for both span writers with `GenAiProviderName`; empty `node:` id is no node; observer durations validated; branded `runSpanAttributes`; `service.name` excluded from resource attributes by type; one OpenAI deployment value; one live tracing handle owns the globals and shutdown is idempotent; `nodeCount` semantics documented and the property test narrowed; shared safe logger; tests for the client→span provider path, LLM node and eval-judge provider wiring, rejected shutdown, old-handle shutdown, background sweep; test helpers deduplicated.
- **Host:** `MLFLOW_EXPERIMENT_ID` reported as ignored; impossible plan state refuses; property test reaches both target refusals; real `TelemetryClient` contract test; `AppInsightsConnection` union; `TrackingUri` / `AppInsightsConnectionString` brands minted by the plan; shared issue formatter; `noopObserver` singleton; comments; test helpers.
- **Example/docs:** `exec bun` for the host pid; host exit status checked; MLflow trace must be OK with token usage; metric-arm scope documented; `parseSince`, `verifySettingsOf`, `bun smoke.ts backends` used by `run.sh`; typed progress, brands, errors and `until` options; tests; doc wording.

## Validation
typecheck clean; lint clean; check:docs ok; frozen lockfile ok; framework 4623 pass / 0 fail; host 5970 pass, 1 fail — a 5 s timeout in the unrelated file spend-ledger property test that passes on rerun; example 44 pass; live smoke against MLflow + Foundry passed.
