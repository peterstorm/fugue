# PR #122 remediation: zod 4.6.6

- Branch `fix/zod-advisory`, scope: the PR as reviewed at `4f92bd6a`.
- Review run: `.claude/reviews/review-and-fix-runs/fz-r1`. 1 critical (upheld 3 to 0), 9 advisories, none refuted.
- Policy publication: run `fz-p1`, digest `0128888549fcd871d3a5aa6097b1887201baede783d4b160c72bf9d8779ad783`.

## Critical

- `pr-test-analyzer-1`: repaired, group `group.schema-fit-verdicts`.
  - DECLARED root cause: the property test's new leaf never drew a string its consumers refuse. Widening it showed two wrong verdicts in `schema-fit.ts`: a loose producer may leave out a key the consumer requires, and a union option was judged reachable by its transformed output instead of its input (older than this PR).
  - DECLARED invariant: every verdict of `schemaFit` agrees with a real parse of the values the producer returns, on every seed.
  - No sibling declared: the test and `schema-fit.ts` are the only two places, both repaired.
  - Check: `project:framework-test`.
  - Historical RED: 6 of 60 runs failed at the reviewed head. After: 0 of 120, and 0 wrong verdicts in about 710,000 generated pairs.

## Advisories (all accepted)

- `pr-test-analyzer-2`: the resume test covers an older manifest version as well as a newer one.
- `pr-test-analyzer-3`: a test for an OpenAI reply without a token count.
- `type-design-analyzer-1`, `code-simplifier-2`: `requiresKey` and `mayOmitKey` hold the only reads of Zod's `optin` and `optout`.
- `code-simplifier-1`: `fitMissingKey` takes the reason, worded once.
- `comment-analyzer-1`, `comment-analyzer-2`: both comments say why.
- `architecture-tech-lead-1`: `checkpoint-version-mismatch` parses without `actual`.
- `architecture-tech-lead-2`: `scripts/__tests__/zod-range.test.ts` holds every manifest to one zod range.

## Validation

Change Gate exception: `typecheck`, undecided, because `scripts/__tests__/zod-range.test.ts` is compiled by `tsconfig.scripts.json`; `bun run typecheck:scripts` passes.

Type check, lint, doc checks, all package and script tests, and the Change Gate.
