# PR #110 remediation: behaviour manifest

- **Branch:** `feat/behaviour-manifest-106`
- **Scope:** the files PR #110 changes, as frozen by the review at `73f5e95b`
- **Review run directory:** `.claude/reviews/review-and-fix-runs/pr110-r3`
- **Policy publication:** run `pr110-r3-policy`, disposition digest `315df5a794c9325b216149eef03484ccd21837d09ff28ea0061ffde1d65589f1`
- **Fix Round:** first. `pr110-r1` (malformed reviewer payload) and `pr110-r2` (reports lost to a Loom capture bug, since fixed) never completed and are abandoned. Their reports led to the ordinary commits `92bcdedf` and `73f5e95b`.

## Criticals

None surviving, none refuted. No Declared Repair Group; the defect family is `not-required`.

## Advisory dispositions (DECLARED): 19 accepted, 2 dismissed

Accepted:

- `code-reviewer-1`: Reading the definition calls Zod's defaultValue getter and so the author's factory. Fill-in keys are now recognised by name, before any read; a test counts the factory's calls.
- `code-reviewer-2`: The gap is real. Zod keeps the class only in _zod.bag, and a probe shows .describe() and .refine() drop it, so hashing it would refuse a run over a reworded description. The limit is documented in ADR-0116 and the authoring guide, the finding's second option.
- `silent-failure-hunter-1`: The resume check now reports which nodes' prompts were not compared, and the runtime logs a warning naming them. The logging stays in the shell; the manifest stays pure.
- `silent-failure-hunter-2`: The runtime logs one warning per resume naming the run and the changed fields, next to the topology-only warning.
- `pr-test-analyzer-1`: Test added as proposed: a removed gate that a topology-only checkpoint still reaches keeps its stored prompt.
- `pr-test-analyzer-2`: Test added as proposed: a gate already waiting keeps the question it asked.
- `type-design-analyzer-1`: Reproduced by the reviewer. The iteration limit and thinking budget are stored as text, so every number a node accepts survives JSON, without narrowing what the factory accepts. Cases with Infinity join the round-trip property.
- `type-design-analyzer-2`: The manifest schemas are readonly at every level, so an in-place edit of the stored baseline does not compile.
- `type-design-analyzer-3`: The node schema refuses a map descriptor on a non-map node and a map node without one.
- `type-design-analyzer-4`: WrappedDagJobLike carries one check result: only a manifest comparison has changes.
- `comment-analyzer-1`: The comment now says that the value of any default or catch, literal or computed, is invisible.
- `comment-analyzer-2`: The cache paragraph now says that those edits do not miss the cache either.
- `comment-analyzer-3`: The version comment now says that resumeContractHash has no such fallback.
- `architecture-tech-lead-1`: A node now declares its settings and its prompt hash separately; only the prompt read is guarded, so no other fault is swallowed. The interface is unreleased.
- `architecture-tech-lead-2`: An edge is stored with its parsed target and its key, so nothing splits the key again. The stored format is unreleased and the contract hash still covers the same keys.
- `code-simplifier-1`: The five spreads are removed; the project type checks without them.
- `code-simplifier-2`: The stored node is looked up once and passed to the prompt merge.
- `code-simplifier-3`: The review prompts are built once and used for both fields.
- `code-simplifier-4`: The test uses the shared helper.

Dismissed:

- `silent-failure-hunter-3`: readable() is in a pure, memoised hash function. Once computed defaults are no longer read, only an object's shape getters and z.lazy getters can throw there, and those throw again, visibly, when the node parses with the schema. ADR-0116 already names the limit.
- `type-design-analyzer-5`: The only code that writes a manifest builds it through DagStamp, which requires both fields, and the one parser refuses a manifest without a fingerprint with a typed error. A union would complicate every Pick over the public PersistedDagContext to rule out a state nothing writes.

Also changed: one test case hashed 300 levels around a recursive schema, which costs quadratic time and timed out on a loaded machine. It now uses 100 levels.

## Refuted-finding audit

None.

## Validation

Framework and host `bun test`, `bun run typecheck`, `bun run lint`, `bun run check:docs`, `bun run check:identity-docs`, `bun run test:scripts`.
