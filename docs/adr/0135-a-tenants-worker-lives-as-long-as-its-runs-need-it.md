# ADR 0135: A tenant's worker lives as long as its runs need it

## Status
Accepted (2026-12-29). Amends [0070](0070-worker-lifecycle-lazy-spawn-idle-evict-eager-pin.md).

## Context

On a multi-tenant host the supervisor starts a tenant's worker when a request arrives, and stops it when none has arrived for `WORKER_IDLE_EVICT_MS` (15 minutes). A durable run goes on without requests: the caller gets a 202, and in Teams the reviewer hears of it when it is ready. Two things followed, both reproduced with the real thin-init, supervisor and worker on Redis:

- **A worker was killed in the middle of a run.** With an idle limit of 3 seconds, a 15-second step was cut off. The worker got SIGTERM and SIGKILL together, so it neither finished nor handed the run over ([0134](0134-a-stopping-host-hands-its-running-runs-over.md)), and nothing was logged.
- **A new pod left the old one's runs alone.** The old pod handed its run over. The new one started no worker, so the run stood at `running` until the tenant's next request. A worker reconciles its runs when it boots, but nothing booted it.

The same gap meant that a tenant's `eagerPin` only kept a worker from being stopped. The deployment guide says that it also starts one.

## Decision

- **One rule says whether a run has something to do.** It is queued, running or re-authorized, its review has a recorded decision, or its re-authorization window has closed. A run that waits for a person has nothing to do. The worker's reconciliation already had this rule; the supervisor now uses the same function (`packages/host/src/hitl/run-work.ts`).
- **An idle worker is stopped only when no run of its tenant has work.** If Redis cannot say, the worker stays.
- **Idle eviction is a drain.** The worker gets SIGTERM and `DRAIN_TIMEOUT_MS`. The liveness sweep kills one that does not stop, as for every drain. Removing a tenant still kills its worker at once.
- **The supervisor starts missing workers without a request:** for a tenant with a run that has work, and for one with `eagerPin`. It looks once at boot, after it has re-adopted the surviving workers, and then every `HITL_RECONCILE_INTERVAL_MS`. It starts them one at a time, and none before the re-adoption has succeeded: that would put a second worker beside a surviving one.
- **Both sweeps ask one question, "why does this tenant need a worker?",** so neither stops what the other would start. The eager pin comes from the tenant's configuration each time. It used to be copied into the worker's state and record when the worker started, so a tenant pinned later was still stopped for being idle. The copies are gone; a record that has one is still read.

Not chosen:

- **A worker that reports its own runs, or refuses to stop.** It solves the first problem only. A new pod has no worker to ask.
- **Counting a running job as activity in the queue.** The queue's jobs are wakeups. A run between two of them has none, and the run store is the record of what is unfinished.
- **Starting every tenant's worker at boot.** Idle tenants would cost memory again, which 0070 set out to avoid.

## Consequences

- A run that waits for days for a review keeps no worker alive. The decision is a request, and starts one.
- The supervisor reads run records of tenants whose worker is idle or missing. It holds the admin connection to Redis already. It writes nothing to a run, but prunes finished, leaked and malformed ids from the active index, as every reader of that list does.
- A record that cannot be read does not count as work: a worker could not go on with it either. The supervisor logs it at each sweep, with the tenant, because no worker may be there to do so.
- A run that crashes its worker each time is tried again at every sweep once the restart budget is spent, where it used to wait for a request. The budget still limits the restarts in between. The run's retention (`HITL_RUN_TTL_SEC`) ends it.
- `SUPERVISOR_MAX_LIVE_WORKERS` counts these workers too, so a tenant with an unfinished run may take the last slot before one with a request does. At the cap it waits, with a warning at every sweep.
- A request that arrives while an idle worker is stopping gets a 503, as during every drain. In a manual run with the real supervisor and worker, an idle worker was gone 8 ms after its signal.
- A single-tenant host has no supervisor and was not affected.

## Verified by

- `packages/host/src/__tests__/supervisor/lifecycle/worker-lifecycle-manager.test.ts`: both sweeps, with runs that have work, have none or cannot be read, with a request arriving in between, with a pin that changes, and before re-adoption.
- `packages/host/src/adapters/__tests__/tenant-run-work.test.ts`: which run states count as work, over the real stores.
- `packages/host/src/__tests__/integration/entrypoint-process.test.ts`: the real supervisor on real Redis starts a worker for a run left behind and for a pinned tenant, none for a quiet one, and one for that tenant too once it has a run.
