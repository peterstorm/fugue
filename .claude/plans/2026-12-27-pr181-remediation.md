# PR #181 remediation

- Branch: `chore/fast-check-5`. The diff is over the review budget, so it was reviewed in three slices that cover every file: `pr181-r1a` (all hand-made changes among 80 files), `pr181-r1b` (65) and `pr181-r1c` (64). Six reviewers each. No critical findings.
- Policy publications:
  - `{"locator":"/home/peterstorm/dev/agentic/fugue-fastcheck5/.claude/reviews/review-and-fix-runs/pr181-p1a","runId":"pr181-p1a","dispositionDigest":"6a05751c5f861d31a737fa6d5e8bf32be680e387f1ec7f3446ba748a37b73420"}`
  - `{"locator":"/home/peterstorm/dev/agentic/fugue-fastcheck5/.claude/reviews/review-and-fix-runs/pr181-p1b","runId":"pr181-p1b","dispositionDigest":"3bccd9d536388b741669e6db9909991eded346978e1c7b100133a1cd840c5800"}`
  - `{"locator":"/home/peterstorm/dev/agentic/fugue-fastcheck5/.claude/reviews/review-and-fix-runs/pr181-p1c","runId":"pr181-p1c","dispositionDigest":"f3c03a882a8819c30bc3f784ea5b2a84fa15198fa63b45d5aa56b5e2bcda022a"}`
- Validation: the affected tests, typecheck (host tests included), lint, and the full suites in CI.

## Change Gate

One declared exception, `typecheck`: the gate finds no tsconfig.json that compiles `scripts/__tests__/property-tests-awaited.test.ts`, because `tsconfig.scripts.json` does. `bun run typecheck` compiles it with that file and passes, and so does `tsc` over the host's tests.

## A failure CI found

The property "either refuses an output before any write or loads it back equal" failed on `new Map([[[], 0], [[], -5e-324]])`. The checkpoint is right. Bun 1.4.4 calls a Map with two alike keys unequal to its own copy, in `toStrictEqual`, `toEqual`, `isDeepStrictEqual` and `Bun.deepEquals`; Node calls it equal. fast-check 5 generates such Maps, 4 did not in 40,000 runs. The property now skips the comparison for a value Bun finds unequal to its own copy. It passed eight times 40,000 runs.

## Advisories, slice a

| code-reviewer-1 | accepted | Fixed: the coin iterator never ends, as before. |
| pr-test-analyzer-1 | accepted | Fixed: the guard also reports a helper around a run that is not awaited. |
| pr-test-analyzer-2 | accepted | Fixed: the guard reads a run split over lines. |
| type-design-analyzer-1 | accepted | Fixed: same as pr-test-analyzer-1. |
| type-design-analyzer-2 | accepted | Fixed: the comment says one call must be awaited before the next. |
| architecture-tech-lead-1 | accepted | Fixed: same as pr-test-analyzer-2. |
| architecture-tech-lead-2 | accepted | Fixed: the corpus of fast-check 4 is restored, and the header says when to regenerate it. |
| code-simplifier-1 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-2 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-3 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-4 | accepted | Fixed: the call is one line again. |
| code-simplifier-5 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-6 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-7 | dismissed | The guard asks for await directly before every run, so that no caller can drop one. An exception for returned promises would weaken it to save one word. |
| code-simplifier-8 | accepted | Fixed: the parentheses are back. |

## Advisories, slice b

| code-simplifier-1 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-2 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-3 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-4 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |

## Advisories, slice c

| code-simplifier-1 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-2 | accepted | Fixed: the layout the codemod changed is restored, here and in every other hunk like it. |
| code-simplifier-3 | accepted | Fixed: the comment no longer names asyncProperty. |
