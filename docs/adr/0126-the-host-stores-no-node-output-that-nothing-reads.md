# ADR-0126: The host stores no node output that nothing reads

## Status
Accepted (2026-12-25). Amends [0083](0083-spend-durability-lives-in-a-ledger-port.md), [0086](0086-root-owned-mapped-child-execution.md) and [0091](0091-node-checkpoints-proved-exact-by-one-allocation-free-walk.md).

## Context

On every run, the host wrote each node's whole output to Redis under `fugue:<tenant>:<dag>:<run>:<node>` and kept it for the checkpoint TTL, 24 hours by default. The writes were laid down for resuming synchronous runs ([#68](https://github.com/peterstorm/fugue/issues/68)), which was never built. Nothing read them:

- a human-review run resumes from its run-store checkpoint;
- a map node resumes from the `$nodes` hash.

They had a cost. Customer data lay in Redis for a day without a use. An output that could not be stored failed the whole request, which broke lead scoring once. On an 886-lead response the writer was about 11 MB of an 11–13 MB request peak.

The writes also did two useful things, neither by design:

1. **They refused an output that JSON changes**, such as `NaN` or a symbol key. The stores that are read back did not check this. Without the writer, a human-review run would continue after its approval with a changed output.
2. **They renewed the run's spend record.** That record otherwise expires a fixed time after the last LLM call. A run that waits at several gates could outlive it and continue with a full budget.

## Decision

- The host wires no `CheckpointWriter`. `$meta`, `$nodes` and `$spend` are the only keys it keeps under a run's prefix.
- **An output is proved exact where it is stored to be read back.** The run-store job checks every node output before it saves a human-review checkpoint. The host's `Checkpointer` checks each output before it saves it for a map. Both use `proveRestorable`, the walk of ADR-0091, and both store the `toJson` bytes it proves. The `Checkpointer` used plain JSON until now, so a map that resumed read a `Date` back as a string and a `Map` or `Set` as an empty object. Outside a map, a synchronous run's outputs are neither stored nor checked.
- **A human-review run renews its spend before each checkpoint save**, through `retainSpend` on `RedisPort`, one `EXPIRE`. If that fails, a run with an LLM budget stops, since its checkpoint could outlive its spend. A run without a budget logs a warning and continues. This is the policy for a ledger that cannot be read.
- The framework keeps the `CheckpointWriter` port for library callers that bring their own.
- `encodeNodeCheckpoint` stays exported. A DAG repository tests with it that its outputs survive a resume.

## Consequences

- A synchronous DAG may return an output that JSON changes. Its HTTP response is still JSON. A map's child outputs are still stored in `$nodes` for the checkpoint TTL, in a synchronous run too, and one that JSON changes still fails the run.
- Map completions stored by an earlier version are read as before. An earlier version that reads new ones, after a rollback in the middle of a map, sees a `Date`, `Map`, `Set` or `undefined` in its tagged form.
- A human-review run with such an output now fails as a `node-crash` that will not be retried, when its wave is saved. It used to fail as `checkpoint-write-failed` at the node.
- A `RedisPort` written outside Fugue needs `retainSpend` in place of the removed combined write. Without it, the run's spend is kept in process memory, and the host logs that at `error`.
- Keys written by earlier versions expire on their own, within the checkpoint TTL.
- Resuming synchronous runs, if it is built, stores progress in the readable `Checkpointer`, and only for DAGs that ask for it.
