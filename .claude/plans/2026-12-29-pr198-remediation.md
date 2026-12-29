# PR #198 remediation

Review `run.pr198-r1`: no criticals, 25 advisories.

## Fixed

- One question for both sweeps (`workerNeedOf`), with `unknown` as its own answer. `eagerPin` is read from the tenant's configuration only; the copies in the worker's state and Redis record are gone. A pin changed while a worker runs now applies.
- `startNeededWorkers` starts nothing until `reconcileReadopt` has succeeded, and says so. It was a comment.
- `tenantHasWork` skips only a value the stores refuse to parse. Every other error is "unknown".
- The supervisor logs a run it cannot read, with the tenant.
- Tests: sequential starts, before and beside re-adopted workers, a changed pin, the repeated sweep and the quiet tenant in the process test.
- Comments, ADR-0135, ADR-0070's status, the deployment guide and the changelog say "a run with something to do", what listing prunes, and where the 8 ms came from. Two needless casts are gone.
- `worker-registry-redis.ts` is split into functions by step (scan, probe, prune), because the change gate refuses functions over 50 lines in a touched file. Its behaviour, messages and tests are unchanged.
- The process test claims a Redis database of its own and keeps its processes in the runner's group. A killed run used to leave a supervisor and its tenants behind, which made the next run time out.

## Not changed

- `isIdle` stays a predicate and no transition of its own: what stops an idle worker is the ordinary drain, and the rule about pins and runs needs I/O the pure module does not have.
- `activeTenantIds` stays beside `spawnConfigFor`: the one implementation derives both from the same snapshot.
- `listActiveRunIds` followed by `getMetadata` reads a waiting run twice per sweep. It is one small Redis read per waiting run every 30 seconds, and the worker's reconciliation does the same.
