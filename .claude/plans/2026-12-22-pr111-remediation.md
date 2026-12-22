# PR #111 remediation: edge schema check

- **Branch:** `feat/edge-schema-compat-107`
- **Scope:** the 20 files PR #111 changes, as frozen by the review at `54aaf390`
- **Review run directory:** `.claude/reviews/review-and-fix-runs/standalone-review-20261222T062258Z-pr107`
- **Policy publication:** run `pr111-r1-policy`, disposition digest `52a2e92994a4afd27e5e4dfbd701fd134f6007f3a72cb91739f493e2ffbf5bdd`
- **Fix Round:** first

## Criticals: four surviving, all repaired

One Declared Repair Group, `group.source-presence`: `code-reviewer-1`, `code-reviewer-2`, `architecture-tech-lead-1`, `architecture-tech-lead-2`.

- **Root cause (DECLARED):** the check took a source to be possibly absent from the kind of its edge. The runtime delivers `undefined` when the source did not run.
- **Invariant (DECLARED):** in a fan-in, a source's key is taken to be possibly `undefined` exactly when some route runs the consumer without the source.
- **Repair:** `topology.ts` moved to `shared/`, so the runtime and the check use the same functions. `possibleActiveSets` lists what each choice of branches activates. "Not always active" alone was not enough: it would refuse nodes that only run together, and a join both branches reach.
- **Siblings (DECLARED):** `cli/lint-checks.ts` checks fan-in keys only and does not judge absence; not affected.
- **Selected check:** `project:framework-test`.
- **Historical RED (DECLARED):** the replaced test in `edge-schemas.test.ts` asserted the wrong result, and the reviewers reproduced both directions on `54aaf390`. The new property test compares the check with `runDag` over every route.

## Advisory dispositions (DECLARED): 29 accepted, 1 dismissed

Accepted:

- `code-reviewer-3`: Reproduced. Answers that rest on a pair still being compared are now kept apart and dropped when that pair turns out not to fit.
- `silent-failure-hunter-1`: Reproduced by two reviewers. The absence of a skipped source is modelled as a union option instead of a method call on the author's schema.
- `silent-failure-hunter-3`: The authoring guide and the EdgeSchemaCounts comment now list every cause of an unknown count, the finding's second option.
- `pr-test-analyzer-1`: Test added as proposed: an edge-schema-mismatch verdict causes a second model request that carries it.
- `pr-test-analyzer-2`: Rows added for enum-keyed records in both directions.
- `pr-test-analyzer-3`: Rows added for loose into strict and for a catchall.
- `pr-test-analyzer-4`: Rows added for tuples of unequal length and a rest element into an array.
- `pr-test-analyzer-5`: Rows added for set into set, set into map and map into object.
- `pr-test-analyzer-6`: Test added for a skippable source into a union join; the key that may be absent is the skipped node's, following the critical repair.
- `type-design-analyzer-1`: Reproduced. A check key is built only from data with an exact text; anything else is equal only to itself.
- `type-design-analyzer-2`: The same defect as code-reviewer-3, fixed with it; its union example is a test.
- `comment-analyzer-1`: The same defect as type-design-analyzer-1; the comment now names schemas too.
- `comment-analyzer-2`: The comment now states what is assumed instead of a false reason.
- `comment-analyzer-3`: The comment now covers the other uses.
- `comment-analyzer-4`: The comment now names the boundaries inside a map.
- `comment-analyzer-5`: The guide and the counts comment list the other causes and say that the counts are per check.
- `comment-analyzer-6`: The comment now says only what this function does.
- `comment-analyzer-7`: The ADR now says that a DAG with an untaken broken branch stops loading.
- `comment-analyzer-8`: The ADR limits the guarantee to unknown definition types and asks for a review on a Zod upgrade.
- `architecture-tech-lead-3`: The same defect as code-reviewer-3, fixed with it.
- `architecture-tech-lead-4`: z.xor is now guarded on both sides. It is recognised by its trait, because a discriminated union also has inclusive === false.
- `architecture-tech-lead-5`: The absent value is its own option, tried before the source's schema, so a default or catch no longer hides it.
- `architecture-tech-lead-6`: The same defect as silent-failure-hunter-1, fixed with it.
- `architecture-tech-lead-7`: Recorded in ADR-0117, the finding's second option. Storing the parsed edit would run a non-idempotent transform twice on what the reviewer wrote, a runtime change for its own issue.
- `architecture-tech-lead-8`: The check and the lint error carry sourcesInside, the maps whose child DAG holds the sources.
- `code-simplifier-1`: Both rules are named once: isClosed and ignoresExtraKeys.
- `code-simplifier-2`: The predicate is named and used for both halves; the cast is gone.
- `code-simplifier-3`: lint.ts uses the guard exported by schema-fit.ts.
- `code-simplifier-4`: The test callback names its arguments.

Dismissed:

- `silent-failure-hunter-2`: The catch is what keeps schemaFit total inside defineDag: letting a reader fault out would stop a host from booting over a DAG that works, which is worse than an undecided edge. The table tests pin a decided answer for every type with a reader, so a reader that stops working fails them.

## Also changed

- `code-simplifier-3` went further than its published decision: the shared guard turned out to be redundant, since the reader already treats anything but a Zod 4 schema as undecidable, so both copies are gone.
- The `runLint` test for the request schema moved from `cli.test.ts` to `edge-schemas.test.ts`.
- `bunfig.toml` at the root loads the host's test exit guard for runs started there. The Loom checks start at the root, so the guard's own test failed under them.
- `wrapDagJobLike` was over the function length limit; its live DAG fields are now built by `liveFieldsOf`.

## Refuted-finding audit

None. The panel upheld all four, two of them with one "uncertain" on intent.

## Validation

Framework and host `bun test`, `bun run typecheck`, `bun run lint`, `bun run check:docs`, `bun run check:identity-docs`, `bun run test:scripts`; the counterexample hunt over about 449,000 random schema pairs.
