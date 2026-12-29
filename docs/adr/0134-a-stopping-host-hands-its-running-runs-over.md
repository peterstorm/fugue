# ADR 0134: A stopping host hands its running runs over

## Status
Accepted (2026-12-29). Amends [0060](0060-hitl-suspend-resume-primitive.md).

## Context

Before the first live host was upgraded, published versions from 0.7.1 to 0.19.0 were run against each other on one Redis, with runs waiting, running and killed in the middle. Two things were wrong, both for runs that take longer than half a minute.

**A stopping host did not keep to `DRAIN_TIMEOUT_MS`.** The setting is documented as the time in-flight runs get, but only open HTTP requests were held to it. The host waited for a running slice as long as it took: 98 seconds in the test. Kubernetes does not wait that long. It kills the host, and the run's lease then stands until it expires, up to `HITL_LOCK_TTL_SEC` (5 minutes) later, before another host may resume it.

**Every reconciliation sweep woke runs that were being worked on.** A wakeup that cannot get a run's lease puts itself back a second later, for as long as the lease is held. Dropping it is not safe, because it may be the wakeup of a decision. The sweep sent a new one every 30 seconds, so a run held for five minutes ended with ten wakeups, each retrying and logging once a second.

## Decision

- **A slice still running when `DRAIN_TIMEOUT_MS` is up is handed over.** Its lease is aborted, which is what already happens when a lease is lost: the node's signal aborts and nothing more is saved. When the slice has stopped, the lease is released and the wakeup goes back to the queue. Another host resumes the run from its last checkpoint, at once.
- **Open requests and running slices share the one drain time.** They are waited for in turn, and the deadline is set once, when the shutdown starts.
- **A sweep skips a run whose lease is held.** Such a run has not lost its wakeup. A worker that died holds its lease until it expires, and the first sweep after that wakes the run.

Not chosen:

- **Merging the waiting wakeups into one.** It needs a marker that both the old and the new version of the host respect, and a marker left behind loses a decision.
- **A shorter lease.** It shortens the wait after a crash, but a Redis that is away for longer than half the lease then stops healthy runs.

## Consequences

- A step that is cut off runs again from its start on the next host. That was already so for a host that was killed. A step with an outside effect needs its idempotency key either way.
- The lease is released only when the step's own code has returned, so two hosts never work on one step. A step that ignores its abort signal therefore holds the stopping host until it is done or the host is killed, and after a kill the wait for the lease applies. HTTP calls given `ctx.signal` stop at once. A database query does not listen to it.
- After a handover the next host may get two wakeups for the run, the returned one and that of its first sweep. The second retries once a second until the slice ends. It stays at one.
- Checkpoints are saved per node, and per child of a map. A run made of steps that each take longer than the drain time still finishes, because the next host gives the step a full `config.timeout`.
- A handover is logged at info level, since every deploy can cause one. The slice no longer logs `hitl: run slice failed` when it lost its lease: it did not fail.
- After a hard kill (out of memory, a lost node) the wait for the lease remains.

## Verified by

- `packages/host/src/hitl/adapters/__tests__/run-queue.test.ts`: the handover, a slice that finishes in time, and a wakeup claimed too late.
- `packages/host/src/__tests__/integration/run-handover.test.ts`: two hosts on real Redis and BullMQ, with a lease far longer than the test.
- `packages/host/src/__tests__/hitl-reconciliation-lifecycle.test.ts`: the host's own shutdown keeps to `DRAIN_TIMEOUT_MS`.
- `packages/host/src/hitl/__tests__/service.test.ts`: a sweep leaves a held run alone and wakes it once it is free.
