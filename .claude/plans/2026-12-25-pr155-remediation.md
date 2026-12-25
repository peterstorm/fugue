# PR #155 remediation

- Branch: `fix/unread-node-writes`. Scope: every file changed against `origin/main` at `a758ee93`.
- Review run: `.claude/reviews/review-and-fix-runs/pr155-r1` (six criticals with one cause, none refuted)
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-unread-writes/.claude/reviews/review-and-fix-runs/pr155-p1","runId":"pr155-p1","dispositionDigest":"34a97e5e83b2d9ba0b23a0f737879e1e9dfc07625e1bc7b2714c93f6577fc262"}`

## The critical

All six (code-reviewer-1, silent-failure-hunter-1, pr-test-analyzer-1, type-design-analyzer-1, comment-analyzer-1, code-simplifier-1) are repaired in one group, `group.map-store-codec`.

- Cause: the host's map store proved an output exact under `toJson`/`fromJson` but wrote it with plain JSON. A `Date`, `Map`, `Set` or `undefined` passed the check and came back changed when the map resumed.
- Repair: the store writes `toJson` bytes and reads them with `fromJson`.
- Sibling: `updateData` in `run-store-job.ts` proves outputs too. The run store writes its state with `toJson`, so that proof already matches its bytes.
- Check: `project:host-test`. Declared historical red: on the reviewed code, `redis-checkpointer.test.ts` and `run-executor.test.ts` fail; the second pauses and resumes a map whose finished child returned a `Date` and a `Set`.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-2 | accepted | Sound: a synchronous map still stores its children's outputs. The changelog and ADR-0126 now say so. |
| silent-failure-hunter-2 | accepted | Sound: the path can name data. It is logged, and the error is generic. |
| silent-failure-hunter-3 | deferred | A spend record evicted by Redis was not noticed before this change either. Telling it from a run that has not spent needs the spend authority's state at renewal, which is its own change. |
| type-design-analyzer-2 | deferred | One path creates resumable contexts, and its tests pin a renewal before every save. A decorator owned by the factory would couple it to the job type for no second caller. |
| type-design-analyzer-3 | accepted | Sound: the renewal now returns the typed failure and the run fails closed as other failed saves do. |
| comment-analyzer-2 | accepted | Same as code-reviewer-2; fixed with it. |
| comment-analyzer-3 | accepted | Sound: the amendment note in ADR-0083 now says that the per-node keys and their collision tests are gone. |
| comment-analyzer-4 | accepted | Sound: the key diagram in deployment.md now shows $meta and $nodes. |
| architecture-tech-lead-1 | accepted | The failure is now typed and non-retriable through the one fail-closed path. The renewal stays in the executor because the job exists before the run's context does. |
| architecture-tech-lead-2 | deferred | A new HostError variant breaks consumers' exhaustive matches. The message already names the node and the reason. |
| architecture-tech-lead-3 | accepted | Same as code-reviewer-2; fixed with it. |
| code-simplifier-2 | accepted | Sound: a blank line was missing. |

## Validation

Type check, lint, docs check, the full host and framework suites on a real Redis, and the Change Gate with `--fix`.
