# #69 — dev services loopback-only: review dispositions

Branch `fix/redis-exposure-69` (worktree `~/dev/agentic/fugue-redis-exposure`), base origin/main `ee9ed6c3`.

## Round 1 (`.claude/reviews/review-and-fix-runs/r69-round1`, reviewed `4dec9c57`)

No surviving criticals. Advisories:

| Finding | Decision | Reason / fix |
|---|---|---|
| silent-failure-hunter-1 | fixed | A compose file that declares `services:` but does not parse, a non-map `services`, and a non-list `ports` are now `unreadable` findings |
| silent-failure-hunter-2 | fixed | Success line states what was read: compose ports, docker/podman run publishes, redis-server invocations |
| pr-test-analyzer-1 | fixed | Source-order pin: both binaries call `warnIfRedisUnauthenticated` after the config parse and before the Redis connect (mutant killed) |
| pr-test-analyzer-2 | fixed | `runCli` takes an output sink; tests over temp git repos for exit 1, 0 (historical record skipped) and 2 |
| pr-test-analyzer-3 | fixed | Cases for `docker container run`, `~~~` fences, non-string `host_ip`, `--bind` with no address |
| type-design-analyzer-1 / code-simplifier-4 | fixed | Service line found by exact (plain or quoted) key, falling back to the `services:` line; never 0; `asRecord` replaces the repeated object guards |
| type-design-analyzer-2 | dismissed | Branding `REDIS_URL`/host adds nothing: the config owns the string, the posture is its only reader, and only the warning builder reads `host` |
| type-design-analyzer-3 | fixed | `isLoopbackAddress` documents why it differs from the host's `isLoopbackHost` (bind-address grammar vs URL hostnames) |
| comment-analyzer-1 | fixed | Test title: the posture, not the driver, reads `127.1` as remote |
| comment-analyzer-2 | fixed | Header says the loopback split comes from the generator's label, not the driver |
| architecture-tech-lead-1 | deferred | A single structural owner needs one boot step shared by two entrypoints whose parse and log flows differ; the ordering is pinned by the source test instead |
| code-simplifier-1/2/3 | fixed | `SourceLine` type, one `unreadable` local, `findingsOf` helper |

## Validation

typecheck, lint (full tier), check:docs, check:identity-docs, check:service-exposure, test:scripts, workspace `bun run test` against a disposable loopback Redis.
