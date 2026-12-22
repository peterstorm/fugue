# ADR-0121: A recorded run is replayed, asking only the models that changed

## Status
Accepted (2026-12-22).

## Context

ADR-0116 records that a prompt or model changed, and ADR-0120 says which nodes it touches. Neither says what the change does to the answers. The one app with an evaluation set, customer-summary, was removed, and its harness with it. Yet each completed durable run is a test case already: its checkpoint holds the input, every node's output, and the settings each model was asked with.

Running the new DAG on the recorded input does not answer the question. It reads today's data, performs its writes again, and asks every model, so a difference in the output can come from anywhere.

## Options Considered

1. **Run the DAG again against test systems.** The data differs from the recording, and somebody has to maintain those systems.
2. **Record every model and HTTP call in the runtime** and play them back. It is the most exact, but it is a new runtime feature that stores much more data, for a need that no DAG has shown yet.
3. **Use the completed checkpoint as it is**, and decide per node whether its recorded output still stands.

## Decision

Option 3, as `replayRun` on `@fuguejs/framework/testing`. It runs the new DAG with the real runtime.

- **Code runs.** A node without side effects is cheap, and running it shows a change in it.
- **A model is asked only where something changed**: its settings or prompt by the behaviour manifest, or its input. With everything else held still, a new output comes from the change, not from a model that varies.
- **Everything else outside answers from the recording and is never run**: reads and writes (also of a hand-written node that asks a model), other external calls, tool loops, and maps with any of these in the child. The node is replaced by one that has no capability and no effect, so a mistake in the plan cannot send a letter.
- **It stops rather than guess.** The replay ends as `unrecorded`, naming the node, at a read, write or other external call that the recorded run did not make or that reaches another resource now, at a map answered from the recording when a step inside it changed, and at a tool loop whose model or input changed. `rerun` lets the author run a node for real.
- **It says what each answer is worth.** Each node is listed as answered by its code, its model or the recording. A recorded answer to an input that has changed since is used, because stopping there would end every replay before a final write, and it is listed in `outdated`.
- **What cannot be known counts as changed.** Without a manifest, with a prompt that does not resolve, or for a node that changed while the run was parked, the model is asked, and a node that reaches anything else outside ends the replay.
- **It gives outputs, not a verdict.** Another output is not a worse one. The author's test decides, and the DAG's own judges are reported when it has them.

## Consequences

- The user message a node builds from its input is code, and the manifest does not see code. After changing `buildInput` or `buildUser`, name the node in `rerun`.
- A tool loop's own calls are not in a checkpoint. A changed one can only be replayed by running its tools.
- A map keeps its gathered output, not its items. A map whose child only calls models is always run again, and its models asked again.
- A map answered from the recording is one answer: a change in the code of a step inside it is not seen.
- A hand-written node with an `external-call` and `llmBehaviour` is taken to call only its model, as in ADR-0116.
- Gates are approved unless the author passes a reviewer. A reviewer's edit in the recorded run is not made again when the gated node itself runs again.
- Only durable runs leave a checkpoint, and the host's expire. Keep the ones worth replaying, and treat them as the personal data they may be.
- One replay is one sample of a model that varies. How often to repeat it, and what pass rate to ask for, is up to the test.

## Related

[ADR-0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md), [ADR-0119](0119-a-dag-is-tested-by-killing-it-at-every-durable-write.md), [ADR-0120](0120-a-dag-version-is-compared-with-the-deployed-one-before-the-deploy.md).
