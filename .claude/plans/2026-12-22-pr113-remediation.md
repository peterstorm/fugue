# PR #113 remediation, round 1

- Branch: `feat/crash-matrix`. Scope: the whole pull request at `877a2671`.
- Review run: `.claude/reviews/review-and-fix-runs/standalone-review-20261222T102341Z-pr113`
- Policy run: `.claude/reviews/review-and-fix-runs/pr113-r1-policy`, digest `abb285af72714e54d719a18c5130bae703cbe0d7650baa3e660c94fedd8d94f7`
- Refuted findings: none.

## Critical findings (declared)

### `architecture-tech-lead-1`: repaired, group `group.real-node-codec`
- Root cause: the kit copied the Redis checkpointer's codec by hand and stored an undefined map item as null.
- Invariant: a map item reads back from the kit's store exactly as from the Redis checkpointer.
- Repair: the kit runs `RedisCheckpointer` over an in-memory driver; the copy is gone.
- Siblings: none. The job state already goes through the shared codec.
- Check: `project:framework-test`. Historical RED: "a map whose items return nothing" fails on the reviewed code with `resume-failed`.

### `comment-analyzer-1`: repaired, group `group.guide-example-counts-unkeyed`
- Root cause: the guide's fake merged all requests without a key into one charge, so its check could not fail.
- Invariant: the printed example fails for a node that does not send its key, or is wrongly declared safe to repeat.
- Repair: a request without a key counts as a charge of its own. A test runs the example as it is printed.
- Siblings: none. No other printed example has a fake that deduplicates.
- Check: `project:framework-test`. Historical RED: the two "fails for a node that ..." cases fail on the reviewed guide.

## Advisories

- `code-reviewer-1`: accepted. Same defect as critical architecture-tech-lead-1: the kit now runs the real Redis checkpointer, so an undefined output stays undefined.
- `silent-failure-hunter-1`: accepted. A run that ends before its crash is now reported as crash-missed, with its error.
- `silent-failure-hunter-2`: accepted. The crash count leaves out the missed crashes, and each is reported.
- `silent-failure-hunter-3`: accepted. A call still running after a second is reported as call-unsettled.
- `silent-failure-hunter-4`: accepted. CrashScenario takes an optional logger.
- `silent-failure-hunter-5`: accepted. Same defect as critical architecture-tech-lead-1; removed with the copied codec.
- `silent-failure-hunter-6`: accepted. Copying the context cannot be told from reading the key without breaking nodes that pass the copy on, so the limit is documented in the guide and on the type.
- `pr-test-analyzer-1`: accepted. Added a case whose node charges through a fake http capability.
- `pr-test-analyzer-2`: accepted. The failing-check case runs with a synchronous and an asynchronous check.
- `pr-test-analyzer-3`: accepted. Added a reroute that charges under a second key.
- `pr-test-analyzer-4`: accepted. Added a class instance whose methods the codec loses, and a Date it keeps.
- `pr-test-analyzer-5`: accepted. Added a call that outlives the bounded wait.
- `pr-test-analyzer-6`: accepted. The floor is now more than 5, well under the lowest draw seen (16 in about 60).
- `type-design-analyzer-1`: accepted. The capabilities type leaves out checkpointer.
- `type-design-analyzer-2`: accepted. The never-reached sentinel is gone: a missed crash is its own failure kind with a CrashSite.
- `type-design-analyzer-3`: accepted. A store that cannot be built for a crash run is reported as crash-missed at that site.
- `type-design-analyzer-4`: accepted. read is no longer declared readonly.
- `comment-analyzer-2`: accepted. The guide says these two faults are found through the author's check.
- `comment-analyzer-3`: accepted. The comment and ADR name writes and node calls, and say that reads are not stopped.
- `comment-analyzer-4`: accepted. The ADR says that a call longer than a second overlaps the resumed run and is reported.
- `comment-analyzer-5`: accepted. The ADR says that an unread key is reported from the undisturbed run.
- `architecture-tech-lead-2`: accepted. Map nodes lose their backoff too; tested with a map that fails once.
- `code-simplifier-1`: accepted. Renamed to replaceNodes, which now covers map nodes as well.
- `code-simplifier-2`: accepted. CrashSite is a named, exported type.
- `code-simplifier-3`: accepted. freshRun holds the shared preparation.
- `code-simplifier-4`: accepted. The element is named isCharge.
- `code-simplifier-5`: accepted. The fake keeps a Set of keys.

## Validation

Full sharded suite, types, lint, docs checks, and the Change Gate with `--fix`.
