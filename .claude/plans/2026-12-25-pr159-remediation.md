# PR #159 remediation

- Branch: `refactor/module-splits-75`. Scope: every file changed against `origin/main` at `8d7d8f6f`, reviewed in three slices because the whole is over the engine's size limit.
- Review runs: `pr159-r1a` (hitl, framework, scripts, acceptance tests), `pr159-r1b` (domain, adapters, docs), `pr159-r1c` (acceptance support), all under `.claude/reviews/review-and-fix-runs`. No criticals, none refuted.
- Policy publications:
  - a: `{"locator":"/home/peterstorm/dev/agentic/fugue-module-splits/.claude/reviews/review-and-fix-runs/pr159-p1a","runId":"pr159-p1a","dispositionDigest":"fea5bbc92652f4734186b6cb857f373b274f5c917535a8794220a759a9473cdc"}`
  - b: `{"locator":"/home/peterstorm/dev/agentic/fugue-module-splits/.claude/reviews/review-and-fix-runs/pr159-p1b","runId":"pr159-p1b","dispositionDigest":"ad748f3e10972774c0a50a1ec3636735f0cb4c5c7a2dd0068757dbc1909bb58d"}`
  - c: `{"locator":"/home/peterstorm/dev/agentic/fugue-module-splits/.claude/reviews/review-and-fix-runs/pr159-p1c","runId":"pr159-p1c","dispositionDigest":"8f0f967efa575532b6a8035b99c0246c559a9fc7a16644581c15f15e8631a8bd"}`

## The fix

- The run service's public types are in `hitl/run-service-contract.ts`; `view-run.ts` is `read-run-view.ts`.
- An approval or re-authorization that fails before its outcome is decided is logged with the formatted error, not only its kind.
- A persisted authority cause without a wire arm does not compile, per kind and reason.
- `resolveAccess` derives the passed-through names itself. A lint rule refuses a cast to a run's access outside `run-access.ts`.
- Helpers and acceptance fakes sit with the concept that owns them; the fake realm verifier rethrows anything that is not jose's own error.
- Duplicate and overlong imports left by the split are tidied; ADR 0094 and three headers name the right modules.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| a/silent-failure-hunter-1 | accepted | The HTTP handler relies on the service having logged the failure, and the kind alone does not say what failed. Log the formatted error, as view-run does. |
| a/silent-failure-hunter-2 | accepted | The attempt has no audit record, so the log line is its only trace; it should say which operation failed. |
| a/silent-failure-hunter-3 | deferred | IN-9 states the choice this questions: a pass that threw is ended best effort and never replayed. Returning a retryable error on a failed settle changes the queue's behavior and the custody rule, which needs its own decision rather than a line in a module split. |
| a/type-design-analyzer-1 | accepted | Sound: ZodType<T> accepts a schema of fewer arms. Pin the kinds before annotating, as errors.ts does for the whole union. |
| a/architecture-tech-lead-1 | accepted | Before the split callers named these types from service.ts. A contract module restores one place to import the service's interface from. |
| a/architecture-tech-lead-2 | accepted | view-run.ts beside run-view.ts is easy to confuse. Rename the shell module read-run-view.ts. |
| a/code-simplifier-1 | accepted | Neither key is read. |
| a/code-simplifier-2 | accepted | One constructor for the variant; no caller mutates the error. |
| a/code-simplifier-3 | accepted | Left by the import rewrite: merge duplicate imports in every file this branch touches. |
| a/code-simplifier-4 | accepted | Left by the import rewrite: restore one name per line for long imports in every file this branch touches. |
| b/code-reviewer-1 | accepted | The drift check lives in run-authority-drift.ts; the ADR bullet names the wrong module. |
| b/type-design-analyzer-1 | accepted | Derive the passed-through names where the access is built, so no caller can pass an overlapping set. |
| b/type-design-analyzer-2 | accepted | The brands now have a small owner file, so the existing single-minter rule family covers them for one row. |
| b/comment-analyzer-1 | accepted | Same defect as code-reviewer-1. |
| b/comment-analyzer-2 | accepted | The views and the drift check read the access too. |
| b/comment-analyzer-3 | accepted | Other modules implement some of the Fns; the header should not claim otherwise. |
| b/comment-analyzer-4 | accepted | The header disagrees with the updated banner below it. |
| b/architecture-tech-lead-1 | accepted | Generic helpers do not belong to the access module's interface. |
| b/architecture-tech-lead-2 | accepted | The equality is only right for the canonical form capability-catalog.ts defines. |
| b/architecture-tech-lead-3 | accepted | Same defect as code-reviewer-1. |
| b/code-simplifier-1 | accepted | Same defect as comment-analyzer-2. |
| b/code-simplifier-2 | accepted | Same defect as code-reviewer-1. |
| b/code-simplifier-3 | accepted | The header should name the modules the file covers. |
| b/code-simplifier-4 | accepted | Duplicate import left by the rewrite. |
| b/code-simplifier-5 | accepted | Duplicate import left by the rewrite. |
| c/silent-failure-hunter-1 | accepted | A harness fault must not read as a refused token: only jose's own errors become a verification failure. |
| c/type-design-analyzer-1 | accepted | One contract, one name: use TokenEndpointScript. |
| c/type-design-analyzer-2 | accepted | The default Graph answer and its captured call belong with the edge fakes. |
| c/architecture-tech-lead-1 | accepted | Both hook types belong with the node observation that implements them. |
| c/architecture-tech-lead-2 | accepted | Neither read waits; both belong in hitl-records.ts. |
| c/architecture-tech-lead-3 | accepted | Same move as type-design-analyzer-2; it also ends the two-way dependency. |
| c/architecture-tech-lead-4 | accepted | RecordedCall is shared call-log vocabulary, so it gets a neutral module. |
| c/code-simplifier-1 | accepted | The default can never take effect. |
| c/code-simplifier-2 | accepted | The banner names content that moved to hitl-dags.ts. |
| c/code-simplifier-3 | accepted | Same move as architecture-tech-lead-1. |
| c/code-simplifier-4 | accepted | Same move as type-design-analyzer-2. |
| c/code-simplifier-5 | accepted | No outside consumer. |
| c/code-simplifier-6 | accepted | The handles recorded and the handles called should be read one way. |
| c/code-simplifier-7 | accepted | One accumulator says the rule once, in the same call order. |
| c/code-simplifier-8 | accepted | Same import-layout fix as slice a's code-simplifier-4. |

## Validation

Type checks (host with tests, framework, scripts), lint, doc links, the full host, framework and script suites, a value-import cycle check, and Loom's Change Gate. The gate's typecheck step stays undecided because no `tsconfig.json` compiles `scripts/contract-brand-families.ts`; `bun run typecheck:scripts` checks that file and passes.
