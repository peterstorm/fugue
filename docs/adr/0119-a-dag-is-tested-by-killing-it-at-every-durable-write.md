# ADR-0119: A DAG is tested by killing it at every durable write

## Status
Accepted (2026-12-22).

## Context

Fugue promises that a run survives the death of its worker, and ADR-0118 makes every effect say what happens when it runs twice. Both depend on code the framework does not see: a key that is declared and not sent, a key made from a clock, a `safeToRepeat` that is wrong, a map item whose output does not come back from the store as it went in. None of these shows in a normal test, because nothing crashes there. Writing a crash test by hand means knowing where the runtime writes, and choosing the one place that matters.

## Options Considered

1. **Check the declarations only**, as `defineDag` and `fugue lint` do. They cannot see into a node.
2. **Kill a real worker** over Redis at random moments. It is closest to production, but slow, not repeatable, and a failure does not say where.
3. **Kill a simulated process at each durable write in turn**, over in-memory stores that behave like the real ones.

## Decision

Option 3, as `crashMatrix` on `@fuguejs/framework/testing`.

It runs the DAG once undisturbed and counts its durable writes. For each write it then starts a fresh run that dies just before it, and another that dies just after it. A new process resumes each from what was saved. What is saved only changes at a write, so a crash at any other moment leaves the resumed run the same stores as one of these.

**It uses the real runtime.** The same `runDag`, state machine and resume check as in production; only the stores and the process are simulated. Durable writes are the job's events and states, the map checkpoints, and the freshness records.

**The stores change values as real ones do.** Job state goes through the codec the job stores use. Map items go through the real Redis checkpointer, over an in-memory driver, so a `Date` comes back as a string. The file checkpointer would keep it. The kit takes the stricter of the two, because the DAG does not know which store the host has.

**A dead process makes no further write or node call.** One it awaits never settles. Node calls it had already started are allowed to finish, since a request that was sent still arrives; that is the worst case for the effect. The resumed run starts after them. A call that takes longer than a second overlaps it, and is reported.

**It reports four things that can go wrong after a crash**: the resumed run fails, its output differs, a node used another key than before, or the author's own `check` throws. A node that never reads the key it declares is reported from the undisturbed run. Only `check` needs anything from the author. It is where the author asserts on their fakes, and the only one that sees a key that was read and not sent, or a wrong `safeToRepeat`.

**It returns failures instead of throwing**, so it works with any test runner, and shows all the crash points that fail.

**`setup` is called for every run.** Fakes hold state, and one that is shared would carry an effect from one crash to the next.

## Consequences

- The number of runs is twice the number of durable writes. With fakes a crash and its resume take a few milliseconds. Retry delays are left out.
- Fakes must give the same answer every time. A run that ends before its crash is reported as `crash-missed`, since that crash was not tried. A fake that answers differently is reported as `output-changed`, which is what a model that answers differently would do to the run as well.
- One crash per run. A second crash during the resume is not tried.
- Work that runs in parallel is tried in the order the fakes finish in, not in every order.
- It does not cover the queue, leases, two workers on one job, or a write that half succeeds. Those belong to the host and to the stores' own tests.
- A node call that never settles after the process died costs a second, and is reported. So is one that itself waits on a durable write, such as a node that runs a DAG of its own with this context.

## Related

[ADR-0060](0060-hitl-suspend-resume-primitive.md), [ADR-0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md), [ADR-0118](0118-an-effect-says-what-happens-when-it-runs-twice.md).
