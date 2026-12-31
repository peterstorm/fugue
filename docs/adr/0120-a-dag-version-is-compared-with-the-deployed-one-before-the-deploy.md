# ADR-0120: A DAG version is compared with the deployed one before the deploy

## Status
Accepted (2026-12-22). Amended by [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md).

## Context

ADR-0116 decides what a changed DAG means for a parked run, but only when the run resumes: after the deploy, once per run, as a `checkpoint-version-mismatch` that someone then has to explain. The Response Cache is the same. A reworded schema description makes a node pay for every call again, and nothing says so beforehand. Everything needed to know both is already written down: each checkpoint carries the manifest it was written under, and the cache key is a hash of the same settings.

## Options Considered

1. **A host endpoint** that compares its parked runs with an uploaded DAG. It knows the runs, but it would load undeployed code into the running host, and it does not help the file runtime.
2. **A CLI that reads Redis.** The framework would need the host's key layout, tenant and credentials.
3. **A CLI over files**: two versions of the DAG, and optionally a directory of saved checkpoints.

## Decision

Option 3, as `fugue diff <before> <after>`.

- **The old version is a file.** Either its `dag.ts`, from another checkout, or a snapshot: `fugue snapshot` prints the manifest at deploy time, so the old code need not be there later. It holds no path or time, so an unchanged DAG prints the same bytes.
- **The verdict comes from the function a resume uses.** `checkResume` moved out of the persistence adapter so both call it. A second implementation would drift, and a check that is wrong once is not used again.
- **Stored runs are judged by their own manifest**, not by `<before>`. Runs older than the last deploy are common, and each may be refused for a different reason. The checkpoints of the file runtime and the host's Redis values are both read, through one parser that the host's resume now shares (`parseDagCheckpoint`), so a corrupt one is found too.
- **Nothing is left out quietly.** A checkpoint that cannot be read, a directory entry without one, a run from neither version, and a prompt that could not be resolved are each listed. A directory where nothing is a checkpoint is not safe: it is most likely the wrong one. An empty one is, since a DAG without parked runs is the normal case. Problems name the corrupt part and never quote the checkpoint, which holds the run's data.
- **`--check` makes it a gate.** It exits 1 when a stored run would be refused or cannot be read, or, without `--runs`, when a run parked under `<before>` would be refused. Without the flag an unsafe diff is a report, and exits 0: ending parked runs can be intended.
- **Cache entries are named by node.** The entries themselves are keyed by the caller's string, which does not say which node wrote them. All of a node's entries are missed together, so the node is the useful answer. A cache miss never makes a diff unsafe.

## Consequences

- What the manifest cannot see, the diff cannot either: the code of a node, a refinement or a transform, and the value of a default.
- It says what would happen to the runs it was given. A run that parks after the checkpoints were saved is covered only by the verdict on `<before>`.
- Both versions are loaded in one process. The old one may use its own copy of the framework, from ADR-0116 on. An older one declares no LLM settings, so its cache entries are reported as unknown.
- A DAG that reads its model from the environment is compared under the environment of the command.
- Saved checkpoints hold everything their runs do. Treat the directory like the store it came from.
- The keys and format of the host's stored runs are now read outside the host. A host test runs the CLI on what its store writes.
- Runs that a caller checkpoints through its own `Checkpointer` are not read. They are stamped with a hash, not a manifest.

## Related

[ADR-0060](0060-hitl-suspend-resume-primitive.md), [ADR-0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md).
