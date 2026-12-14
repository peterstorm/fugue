# PR #100 remediation — the host diagnostic binding leaves `hitl/`

**Branch:** `refactor/host-diagnostics-96` (worktree `/home/peterstorm/dev/agentic/fugue-diagnostics-96`)
**PR:** https://github.com/peterstorm/fugue/pull/100 (closes #96)
**Review run:** `.claude/reviews/review-and-fix-runs/standalone-review-20261214T155638Z-pr100`
**Disposition run:** `.claude/reviews/review-and-fix-runs/standalone-disposition-20261214T161248Z-pr100`
**Provenance:** every declaration below is `DECLARED`; only the registered checks are `OBSERVED`.

## Review outcome (from `result.json`, digest `cf266bd3…`)

- Surviving criticals: **0**
- Refuted criticals: **0**
- Advisories: **17**

## Surviving-critical dispositions

None — no Declared Repair Group, no selected check. Remediation starts with
`defectFamily: {"kind":"not-required"}`; the engine will assess `not-required`.

## Refuted-finding audit

None.

## Advisory dispositions (full ordered inventory, published)

| # | Advisory | Decision |
|---|---|---|
| 1 | pr-test-analyzer-1 — binding exemption never asserted | accepted |
| 2 | pr-test-analyzer-2 — exemption not pinned to capability-manager.ts alone | accepted |
| 3 | pr-test-analyzer-3 — no namespace-qualified binding fixture | accepted |
| 4 | type-design-analyzer-1 — second stderr default is a per-call parameter | accepted |
| 5 | type-design-analyzer-2 — `dagId`/`runId` widened to `string` | accepted |
| 6 | type-design-analyzer-3 — `DiagnosticFallback` not re-exported | dismissed (superseded by #4) |
| 7 | type-design-analyzer-4 — lint verdict elements not decoded | accepted |
| 8 | type-design-analyzer-5 — fixture text may contain a newline | accepted |
| 9 | comment-analyzer-1 — backtick exemption described wider than enforced | accepted |
| 10 | comment-analyzer-2 — capability-manager citation points at the wrong doc | accepted |
| 11 | comment-analyzer-3 — rule description overstates the tree | accepted |
| 12 | comment-analyzer-4 — fix hint contradicts the exemption | accepted |
| 13 | comment-analyzer-5 — module doc says every shell uses the binding | accepted |
| 14 | architecture-tech-lead-1 — channel is each caller's, not the binding's | accepted |
| 15 | architecture-tech-lead-2 — fallback threaded through five HTTP signatures | accepted |
| 16 | code-simplifier-1 — error-handler spells the stderr sink again | accepted |
| 17 | code-simplifier-2 — `discloseAndLogHostError` twin missing | deferred to the #75 deepen pass |

Reasons are recorded verbatim in the disposition artifact; the essential ones:

- **#4/#14/#15/#16 (accepted, one root cause):** `logWithoutThrowing` keeps
  `writeFallback` as an optional per-call default, and `createErrorHandler`
  spells `(diagnostic) => process.stderr.write(diagnostic)` again. The fix is
  to own the channel in the binding: `logWithoutThrowing(logger, level,
  message, data)` writes stderr itself; `error-handler.ts` drops
  `ErrorHandlerFallback` and its threading through `respondWithHostError`,
  `respondWithDisclosure`, `logErrorWithoutThrowing` and `createErrorHandler`;
  `run-authority-refused-response.ts` drops its optional fallback. The two
  fallback tests move to the existing `withStderrCaptured` fixture, plus a
  throwing `process.stderr.write` spy for the both-throw row. No production
  caller ever passed a channel.
- **#5 (accepted):** `discloseAndLogFrameworkError`'s `run` parameter becomes
  `{ readonly dagId: DagId; readonly runId: RunId }`; both call sites already
  hold branded values.
- **#7/#8 (accepted):** `parseVerdict` decodes each wire element (string
  `file`, integer `line`, string `rule`, string `text`) and throws on
  mismatch; `refused`/`allowed` reject a fixture text containing `\n`.
- **#1/#2/#3 (accepted):** the lint-rule suite gains a positive assertion for
  the binding's own exemption, a refused fixture at
  `packages/host/src/domain/forger.ts` (pinning the exemption to the file, not
  the directory), and a namespace-qualified `rule.logWithoutThrowingTo(...)`
  refused line.
- **#9–#13 (accepted):** the rule description and hint and the binding's
  header state what the tree and the regex actually enforce: one shell binding
  over stderr (`packages/host/src/diagnostic-logging.ts`), `capability-manager.ts`
  exempt because the functional core cannot import a shell module, the sync
  and lifecycle boundaries not admitting the binding, and a backtick-wrapped
  mention (not any prose inside a longer code span) being the exemption.
- **#6 (dismissed):** with the fallback parameter gone, the binding's signature
  no longer names `DiagnosticFallback`; re-exporting it would add a surface no
  caller obtains through the binding. The domain still exports it.
- **#17 (deferred):** a host-error twin of `discloseAndLogFrameworkError` would
  need an arbitrary extra-data parameter to cover three different messages and
  fields (`dagId`; `context`/correlation; none); that is a design decision
  about the binding's interface, and the PR description already reserves this
  cluster for the #75 deepen pass.

## Accepted advisory fixes (files to change)

- `packages/host/src/diagnostic-logging.ts` — own the stderr channel; brand
  `dagId`/`runId`; truthful header.
- `packages/host/src/http/middleware/error-handler.ts` — drop
  `ErrorHandlerFallback` and the threaded fallback.
- `packages/host/src/http/run-authority-refused-response.ts` — drop the
  optional fallback.
- `packages/host/src/__tests__/middleware/error-handler.test.ts` — capture
  stderr; no injected fallbacks.
- `.claude/linter/rules/host-diagnostic-fallback-single-binding.json` —
  description and fix hint.
- `scripts/__tests__/host-diagnostic-binding-rules.test.ts` — three fixture
  gaps, binding exemption assertion, single-line fixture guard.
- `scripts/__tests__/support/lint-fixture-project.ts` — decode each
  violation element.

## Validation commands (mine, not remediation evidence)

```bash
bun run typecheck
bun test packages/host/src/__tests__/middleware/error-handler.test.ts
bun test scripts/__tests__/host-diagnostic-binding-rules.test.ts scripts/__tests__/contract-brand-rules.test.ts
bun test packages/host
bun test scripts/
bun run lint
bun run check:docs
bun run check:identity-docs
```

The registered remediation run re-runs its own checks (none selected here) and
audits/stages the dirty paths itself; nothing is staged by hand.
