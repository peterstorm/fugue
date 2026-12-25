# PR #149 remediation

- Branch: `chore/typecheck-host-tests`. Scope: every file changed against `origin/main` at `9fccb91f`.
- Review run: `.claude/reviews/review-and-fix-runs/pr149-r1` (no criticals, none refuted)
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-host-test-types/.claude/reviews/review-and-fix-runs/pr149-p1","runId":"pr149-p1","dispositionDigest":"6529b372c85f247ebb16b8bcb558aef0fb030ae6a41ce7485f573c9e35d4844d"}`

## The fix

A cache entry, a checkpoint and a spend record always expire: every TTL is now a required number. The supervisor names the settings it reads. The tests share their fixtures instead of casting or copying them.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | A test runs one LLM call without a checkpoint and asserts the TTL passed with the spend. |
| type-design-analyzer-1 | accepted | The cache, the checkpoint writer, the checkpointer and the spend ledger now require their TTL, and the branches that wrote a key without expiry are gone. |
| type-design-analyzer-2 | accepted | The fixture varies only the authority and the status, and goes through recordedAs, so the record is checked against the production type. |
| type-design-analyzer-3 | accepted | One shared fakeCapabilityHandle checks the lifecycle fields. Only the unknown name and the client are cast. |
| type-design-analyzer-4 | accepted | SupervisorDeps.config names the six settings the supervisor reads. The shared test config satisfies it without a cast. |
| comment-analyzer-1 | accepted | The two comments sit on the functions they describe. |
| architecture-tech-lead-1 | accepted | The cache, the checkpoint writer, the checkpointer and the spend ledger now require their TTL, and the branches that wrote a key without expiry are gone. |
| architecture-tech-lead-2 | accepted | SupervisorDeps.config names the six settings the supervisor reads. The shared test config satisfies it without a cast. |
| architecture-tech-lead-3 | accepted | The three constructors return their own variant, and the test's narrowing helper is gone. |
| architecture-tech-lead-4 | accepted | One shared fakeCapabilityHandle checks the lifecycle fields. Only the unknown name and the client are cast. |
| architecture-tech-lead-5 | accepted | The fixture varies only the authority and the status, and goes through recordedAs, so the record is checked against the production type. |
| code-simplifier-1 | accepted | The two comments sit on the functions they describe. |
| code-simplifier-2 | accepted | This test and three other supervisor tests import the shared setup. |
| code-simplifier-3 | accepted | Every private copy of the tenant-id helper is replaced by the shared one. |
| code-simplifier-4 | accepted | Both tests use one shared modelsOf, which fails on an empty list. |
| code-simplifier-5 | accepted | Merged in the five named files and wherever else this branch added a second import. |
| code-simplifier-6 | accepted | The cache, the checkpoint writer, the checkpointer and the spend ledger now require their TTL, and the branches that wrote a key without expiry are gone. |

## Validation

Type check (now including the host's tests), lint, docs check, the script tests, the full host suite in two shards, the Redis tests against a real Redis, and Loom's Change Gate.
