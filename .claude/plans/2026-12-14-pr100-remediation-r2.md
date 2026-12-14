# PR #100 remediation, round 2

**Branch:** `refactor/host-diagnostics-96` (worktree `/home/peterstorm/dev/agentic/fugue-diagnostics-96`)
**Predecessor review:** `.claude/reviews/review-and-fix-runs/standalone-review-20261214T155638Z-pr100`
**Predecessor disposition:** `.claude/reviews/review-and-fix-runs/standalone-disposition-20261214T161248Z-pr100`
**Successor review:** `.claude/reviews/review-and-fix-runs/successor-review-20261214T163938Z-pr100` (digest `859bf5b2…`)
**Successor disposition:** `.claude/reviews/review-and-fix-runs/standalone-disposition-20261214T163938Z-pr100-r2` (digest `0e977706…`)
**Provenance:** every declaration below is `DECLARED`; only the registered checks are `OBSERVED`.

## Successor outcome (engine-owned)

- 28 origins carried forward: **14 resolved**, **14 active advisories**
- Surviving criticals: **0** — Refuted criticals: **0**
- No Declared Repair Group, no selected check. Remediation starts with
  `defectFamily: {"kind":"not-required"}`.

## Prior dispositions carried forward

- 14 resolved origins remain `accepted`; no further work.
- `06857073…` (type-design-analyzer-3) stays `dismissed`.
- `4b9e8b7b…` (code-simplifier-2) stays `deferred` to the #75 deepen pass.

## Active advisory fixes in this round (14)

1. **`57f7d6eb…` (type-design-analyzer-5):** `bindingFixtureAt` builds `Line`
   records directly from `BINDINGS`, bypassing `fixtureLine`'s single-line
   guard. Route it through `refused`/`allowed`.
2. **`237f20f2…` (pr-test-analyzer-4):** add a refused boundary fixture at
   `packages/host/src/domain/importer.ts` showing the functional core may not
   import the binding.
3. **`84ef5887…` (pr-test-analyzer-5) and `0799cb63…` (code-simplifier-4):**
   move the binding's `describe("logWithoutThrowing")` block out of
   `hitl/__tests__/run-store-job.test.ts` into a new
   `packages/host/src/__tests__/diagnostic-logging.test.ts`.
4. **`78f50c20…` (code-simplifier-3):** the moved tests use the shared
   `withStderrCaptured` fixture instead of the local re-implementation.
5. **`ed5fbad7…` (type-design-analyzer-6):** brand `RefusalCorrelation`'s
   `dagId`/`runId` as `DagId`/`RunId`; update the two test literals that pass
   an unbranded string.
6. **`28274b3d…` (comment-analyzer-6):** drop "namespace import" from the rule
   description's refused forms (the pattern only matches the identifier).
7. **`38d885fb…` (comment-analyzer-7) and `d5b34990…` (architecture-tech-lead-3):**
   replace "any unquoted mention" with the scope the pattern enforces.
8. **`da188a25…` (comment-analyzer-8):** retitle the refusal row to include
   the functional core.
9. **`520d2591…` (comment-analyzer-9):** add the run routes' refused
   re-authorization (`runs.ts`) to the renderer's surface list.
10. **`0fda3f2c…` (code-simplifier-5):** make `DiagnosticFallback`
    module-private in `domain/diagnostic-logging.ts`; no module names it
    outside that file.

## Files to change

In frozen scope: `.claude/linter/rules/host-diagnostic-fallback-single-binding.json`,
`packages/host/src/domain/diagnostic-logging.ts`,
`packages/host/src/http/run-authority-refused-response.ts`,
`packages/host/src/hitl/__tests__/run-store-job.test.ts`,
`scripts/__tests__/host-diagnostic-binding-rules.test.ts`.

Support paths (outside the frozen scope, named at remediation start):
- `packages/host/src/__tests__/diagnostic-logging.test.ts` (new)
- `packages/host/src/__tests__/handlers/run-authority-refused-response.test.ts`
- `packages/host/src/__tests__/delegation-client-wire.contract.test.ts`
- this plan file

## Validation commands (mine, not remediation evidence)

```bash
bun run typecheck
bun test packages/host/src/__tests__/diagnostic-logging.test.ts
bun test packages/host/src/__tests__/handlers/run-authority-refused-response.test.ts
bun test packages/host/src/__tests__/delegation-client-wire.contract.test.ts
bun test packages/host/src/hitl/__tests__/run-store-job.test.ts
bun test scripts/__tests__/host-diagnostic-binding-rules.test.ts
bun test packages/host
bun test scripts/
bun run lint
bun run check:docs
bun run check:identity-docs
```

The registered remediation run re-runs its own checks (none selected) and
audits/stages the dirty paths itself; nothing is staged by hand.
