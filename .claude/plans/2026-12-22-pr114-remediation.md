# PR #114 remediation, round 1

- Branch: `feat/fugue-diff`; scope: the whole branch against `origin/main`.
- Review run: `.claude/reviews/review-and-fix-runs/pr114-review-r1`
- Policy publication: run `pr114-policy-r1b`, disposition digest `82167ccab9e1a9e2acf93c0b584c23b26d622e4735dd54039cdfa1fbe3c98194` (corrects `pr114-policy-r1`)
- Surviving criticals: none. Refuted criticals: none. Defect family: not required.

## Advisories

- `code-reviewer-1`: accepted. True: the whole parsed context stayed referenced. Only the phase and stamp are kept now (storedStampOf).
- `code-reviewer-2`: accepted. True for a directory with only ignored entries: it is no longer safe. An empty directory stays safe, because a DAG without parked runs is the normal case; the documented export now stops on a failed lookup and prints its counts.
- `code-reviewer-3`: accepted. True: a tool-loop node falls back to its system text. The guide states the exception.
- `silent-failure-hunter-1`: accepted. Same as code-reviewer-2: only-ignored is not safe, empty is safe and documented.
- `silent-failure-hunter-2`: accepted. True: the documented loop now uses set -euo pipefail, redis-cli -e, jq -e and prints exported and active counts. Run against a stand-in redis-cli, including a lost record.
- `silent-failure-hunter-3`: accepted. True: the CLI now parses with the host resume's own parser (parseDagCheckpoint).
- `pr-test-analyzer-1`: accepted. True: tests added for LLM settings on one side only, in both directions, and on neither.
- `pr-test-analyzer-2`: accepted. True: the bin test asserts exit 1 and ok:false for a failed snapshot.
- `type-design-analyzer-1`: accepted. True: StoredStamp makes a manifest without a fingerprint unrepresentable for checkResume and the report.
- `type-design-analyzer-2`: accepted. True: the arms held to nothing or topology carry an empty changes tuple.
- `type-design-analyzer-3`: accepted. Same as code-reviewer-2, with the split this finding proposes: only-ignored is not safe, empty is.
- `type-design-analyzer-4`: accepted. Accepted for the duplicate format rule: isDagFingerprint is its one definition. No brand: the fingerprint is a plain string in the public RunMeta and error types, which a brand would change for every caller.
- `comment-analyzer-1`: accepted. True: the CLI now uses the resume parser, so the claim holds; comment and ADR reworded.
- `comment-analyzer-2`: accepted. True: a problem now names only the corrupt part, so no stored text can appear. Tested with a hostile node id.
- `comment-analyzer-3`: accepted. True: unstamped added to the guide and the type comment.
- `comment-analyzer-4`: accepted. True: the guide explains against: "nothing".
- `comment-analyzer-5`: accepted. True: the comment on safe names unreadable runs and the wrong-directory case.
- `comment-analyzer-6`: accepted. True: the help text says "or cannot be read".
- `comment-analyzer-7`: accepted. True: period added.
- `comment-analyzer-8`: accepted. True: the sentence moved after the ADR-0116 link and cites ADR-0120.
- `architecture-tech-lead-1`: accepted. Same as code-reviewer-1.
- `architecture-tech-lead-2`: accepted. True: the envelope parser moved from the host to the framework and both call it.
- `architecture-tech-lead-3`: accepted. True: llmByNode in behaviour-manifest.ts is the one listing; unresolvedPrompts and the cache report derive from it.
- `code-simplifier-1`: accepted. True: attempt is now one call to tryCatchAsync.
- `code-simplifier-2`: accepted. True: JOURNAL_SCHEMA_VERSION replaces the literal.
- `code-simplifier-3`: accepted. Same as architecture-tech-lead-3.
- `code-simplifier-4`: deferred. True, but the callers are cli/new.ts and cli/compose.ts, outside the reviewed scope. compose.ts holds a 240-line function the Change Gate refuses in any touched file, so dropping `positional` belongs with splitting it.
- `code-simplifier-5`: accepted. Same as comment-analyzer-7.

## Validation

Full framework and host suites, `bun run typecheck`, `bun run lint`, `bun run check:docs`, `bun run check:identity-docs`, `bun run test:scripts`, and the Change Gate against HEAD.
Change Gate exception: `typecheck` is undecided because no `tsconfig.json` compiles `packages/framework/bin/fugue.ts`; `tsconfig.bin.json` does, and `bun run typecheck` runs it and passes.
