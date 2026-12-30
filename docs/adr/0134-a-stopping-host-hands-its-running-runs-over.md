# ADR 0134: A stopping host hands its running runs over

## Status
Accepted (2026-12-29). Amends [0060](0060-hitl-suspend-resume-primitive.md).

## Context

Before the first live host was upgraded, published versions from 0.7.1 to 0.19.0 were run against each other on one Redis, with runs waiting, running and killed in the middle. Two things were wrong, both for runs that take longer than half a minute.

**A stopping host did not keep to `DRAIN_TIMEOUT_MS`.** The setting is documented as the time in-flight runs get, but only open HTTP requests were held to it. The host waited for a running slice as long as it took: 98 seconds in the test. Kubernetes does not wait that long. It kills the host, and the run's lease then stands until it expires, up to `HITL_LOCK_TTL_SEC` (5 minutes) later, before another host may resume it.

**Every reconciliation sweep woke runs that were being worked on.** A wakeup that cannot get a run's lease puts itself back a second later, for as long as the lease is held. Dropping it is not safe, because it may be the wakeup of a decision. The sweep sent a new one every 30 seconds, so a run held for five minutes ended with ten wakeups, each retrying and logging once a second.

## Decision

- **A slice still running when `DRAIN_TIMEOUT_MS` is up is handed over.** The node's signal aborts, and no further step starts. When the running step has returned, the host puts a new wakeup in the queue and releases the lease. Another host resumes the run from its last checkpoint.
- **A handover is not a lost lease.** The stopping host still owns the run, so it keeps renewing the lease until the step has returned. A step that finishes all the same has its result saved. If it was the last one, the run completes.
- **What ends a run still ends it during a handover.** A step that outlasts `config.timeout` fails the run, as does a checkpoint that cannot be written, or a used review decision that cannot be cleared. Handing those over would start the step a second time beside the first, repeat one that is done, or apply the old decision to a new review. Any other error after the stop counts as the stop itself, because a step reports its abort in its own way. It is logged, and a step that failed for a reason of its own fails again on the next host.
- **Open requests and running slices share the one drain time.** It starts with the shutdown. The host stops taking wakeups then too, so it does not start a run only to hand it over.
- **A sweep skips a run whose lease is held.** Such a run has not lost its wakeup. A worker that died holds its lease until it expires, and the first sweep after that wakes the run.

Not chosen:

- **Merging the waiting wakeups into one.** It needs a marker that both the old and the new version of the host respect, and a marker left behind loses a decision.
- **A shorter lease.** It shortens the wait after a crash, but a Redis that is away for longer than half the lease then stops healthy runs.

## Consequences

- A step that is cut off runs again from its start on the next host. That was already so for a host that was killed. A step with an outside effect needs its idempotency key either way.
- A handover does not put two hosts on one step, because the lease is held and renewed until the step's own code has returned. A step that ignores its abort signal therefore holds the stopping host until it is done, `config.timeout` is up or the host is killed. After a kill the wait for the lease applies. HTTP calls given `ctx.signal` stop at once. A database query does not listen to it.
- A lease that is really lost, because Redis was away for longer than the lease lasts, can still overlap with a step that ignores its signal. That was so before.
- After a handover the next host may get two wakeups for the run, the returned one and that of its first sweep. The second retries once a second until the slice ends. It stays at one. If the slice ended at a review, that wakeup finds no decision and leaves the run waiting (2026-12-30; before that it ran the gate again for a moment, in which an approval naming no gate was refused).
- Checkpoints are saved per node, and per child of a map. A run whose steps each take longer than the drain time gets on as long as some host stays up for the length of a step: the next host starts the step from its beginning, with a full `config.timeout`.
- A handover is logged at info level, since every deploy can cause one. The error the step stopped with is on that line.
- A step with retries uses one of them up if it reports the stop as a failure of its own.
- A host of version 0.19.0 or older does not hand over. Stopping one goes as described under Context.
- After a hard kill (out of memory, a lost node) the wait for the lease remains.

## Verified by

- `packages/host/src/hitl/adapters/__tests__/run-queue.test.ts`: the lease is held and renewed until the step returns, a slice that finishes in time, a wakeup claimed too late, and a close that gives up.
- `packages/host/src/hitl/adapters/__tests__/run-executor.test.ts`: a step that follows its signal, one that ignores it, the last step, a failed checkpoint, a decision that stays behind and `config.timeout`.
- `packages/host/src/__tests__/integration/run-handover.test.ts`: two hosts on real Redis and BullMQ, with a lease far longer than the test.
- `packages/host/src/__tests__/hitl-reconciliation-lifecycle.test.ts`: the host's own shutdown keeps to `DRAIN_TIMEOUT_MS`.
- `packages/host/src/hitl/__tests__/service.test.ts`: a handed-over run stays running and completes on its new wakeup, and a sweep leaves a held run alone and wakes it once it is free.
