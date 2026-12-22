# PR #109 remediation — LLM response cache key

- **Branch:** `fix/llm-cache-key-model`
- **Scope:** the 8 files PR #109 changes over `main`
- **Review run directory:** `.claude/reviews/review-and-fix-runs/pr109-r1`
- **Policy publication:** run `pr109-r1-policy`, disposition digest `5452b0d6870a898ba3f2129078ac2cc1f867b6ed30e7e8f762c0721d52eb8ca1`
- **Fix Round:** first

## Criticals

None surviving, none refuted. No Declared Repair Group; the defect family is `not-required`.

## Advisory dispositions (DECLARED): 9 accepted

- `type-design-analyzer-1`: `:`-joined parts were not injective. The model and prompt fingerprint are now one fixed-length hash suffix.
- `code-simplifier-2`: `promptFingerprint` is required; two pipeline tests outside the scope supply it.
- `code-simplifier-1`: the tools node's default key no longer hashes the system prompt a second time.
- `pr-test-analyzer-1`: each factory has a prompt-edit test under a custom key.
- `code-reviewer-1`, `comment-analyzer-2`, `architecture-tech-lead-1`: the authoring guide says what each factory's fingerprint covers.
- `comment-analyzer-1`: the changelog names only the affected cases.
- `comment-analyzer-3`: the tools node's `computeCacheKey` comment names the fingerprint and what a custom key must cover.

Not in this inventory: `thinking`, and the tool set under a custom key, are still outside the key. fugue#106 derives the key from the behaviour manifest and covers them.

## Refuted-finding audit

None.

## Validation

Framework and host `bun test`, `bun run typecheck`, `bun run lint`, `bun run check:docs`, `bun run check:identity-docs`.
