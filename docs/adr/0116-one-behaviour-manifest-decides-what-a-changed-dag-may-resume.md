# ADR-0116: One behaviour manifest decides what a changed DAG may resume

## Status
Accepted (2026-12-21). Amended by [0143](0143-a-run-may-continue-past-a-schema-it-no-longer-reads.md), and 2027-01-02 (#233): eval judges are tracked and recorded, never refused.

## Context

A durable run can outlive the DAG revision that started it: it parks for a human, the DAG is redeployed, and the run resumes under new code. What decided whether that was safe was `dagFingerprint`, a hash of topology only: ids, node kinds, edges and predicate versions. Everything else could change unseen.

- **A changed schema resumed.** A stored output written under the old `outputSchema` reached nodes that expected the new one.
- **A removed or added human-review gate resumed.** The gates are part of the persisted machine context, so a run kept the old ones and an added review was silently skipped.
- **A changed model or prompt resumed without a trace.** The run mixed answers from two models and nothing recorded it.

The Response Cache decided the same question ("is this still the same behaviour?") on its own, and got it wrong in its own way: under a custom `computeCacheKey`, a change of thinking budget, tools or output schema returned the old answer.

## Options Considered

1. **Widen `dagFingerprint`.** One hash, but it can only say yes or no: a prompt typo fix would refuse every parked run. It also changes the hash, so every checkpoint in flight is refused at the upgrade.
2. **Refuse nothing, re-validate stored outputs on read.** Zod would catch an output that no longer parses, but not a gate, a changed meaning, or a model change.
3. **A plain-data manifest per node, stored with the checkpoint and compared field by field on resume.**

## Decision

Option 3.

- **The manifest** (`packages/framework/src/checkpoint/behaviour-manifest.ts`) describes each node: kind, input and output schema shape, gate and its prompt, side effect, confidence mode, and for an LLM node its model, prompt hash, thinking budget, output contract, tools, tool choice and iteration limit. A map node includes its child DAG. It is built, parsed and compared by pure functions.
- **Every field has a fixed effect.** `refuse`: topology, kind, schemas, gate, the resource read or written, confidence mode, a map's `childOutputSchema` and `widthFrom`. `record`: everything about the LLM call, the reviewer's prompt, an external call's resource, a map's `maxWidth`. Stored outputs stay valid across a recorded change; later nodes only answer differently.
- **A refusal names what changed.** `checkpoint-version-mismatch` carries `changes`: node, field, from, to.
- **A recorded change stays on the run.** The checkpoint keeps the list, and one `behaviour-changed` observer event is emitted per field. The framework log names the changed fields once per resume.
- **An unknown value never replaces a known one.** A registry prompt that cannot be read during one resume keeps its stored hash, so the next edit is still recorded, and the framework log names the node.
- **A changed reviewer prompt takes effect.** A gate the run has not reached asks the deployed question. A gate already waiting keeps the one it asked.
- **The Response Cache uses the same description.** Its key is the caller's key plus a hash of the node's LLM behaviour, so the two can no longer disagree.
- **A new authored field cannot be forgotten.** Coverage tables are typed over the keys of `NodeDef`, `MapNodeDef`, `DagDef`, edges, predicates, gates, tools and both LLM factory configs: a field that is neither tracked nor excluded with a reason does not compile.

Three questions the issue left open:

- **A schema or gate change is refused whether or not the node has run yet.** The stored context holds the gates and does not record which schema a pending node was compiled with, so "not reached yet" cannot be relied on. Refusing can be loosened later; a skipped review cannot be undone.
- **A schema is identified from its Zod definition, not from rendered JSON Schema.** Rendering evaluates computed defaults, which can differ per process and would refuse an unchanged DAG, and it throws on legal schemas (a bigint default, a computed catch), which would hide every other field. The definition shows the types and constraints, so an equivalent schema written another way (`z.int()` for `z.number().int()`) counts as changed. The body of a refinement or transform is code, and editing it is not detected. A default or catch counts as present, but its value is not compared, for the resume check or the Response Cache: it may be computed, and a stored output already holds the value that was filled in. Three parts of a schema can still change unseen: the class of a `z.instanceof`, which Zod drops once the schema is described, so that hashing it would refuse a run over a description; one whose getter throws; and one behind a getter that builds new schemas without end, past the first 10,000 parts. Descriptions and field order do not count for the resume check; descriptions do count for the Response Cache, because the model reads them.
- **Checkpoints in flight are kept.** `dagFingerprint` and `FRAMEWORK_VERSION` are unchanged. A checkpoint without a manifest is held to its topology, as before, with a warning in the framework log, and is stamped at its next write.

## Consequences

- Deploying a schema or gate change refuses the runs parked under the old one. Let them finish first, or start them again.
- What has no stable identity stays invisible: the bodies of `run`, `buildInput`, `buildUser`, `reduce`, refinements and transforms. An edge predicate keeps its explicit `version` for that reason.
- The first upgrade misses the Response Cache once for every LLM node.
- The manifest is versioned. A Zod upgrade that changes how schemas are defined internally changes the hashes; a pinned test fails when that happens, and `BEHAVIOUR_MANIFEST_VERSION` must be bumped. A checkpoint of another manifest version is held to its topology only, with the same warning. A malformed manifest fails the resume with `checkpoint-corrupt`.
- `Checkpointer` callers who drive their own resume can stamp `resumeContractHash(dag)` where they stamped `dagFingerprint(dag)` to get the same refusals, without the field names or the record of accepted changes. It is one string, so there is no version fallback: switching to it, or bumping how it is derived, refuses runs stamped with the old value. Let those finish first, or keep comparing them with the old hash.
- A rollback to a framework without the manifest still reads these checkpoints: the fingerprint is still written.

## Amendment — eval judges are tracked and recorded (2027-01-02, #233)

**Status:** Accepted. Adds `evalJudges` to the manifest's `record` fields.

A manifest stores each eval judge's id and a stable hash of its config, and `diffBehaviour` reports an added, removed or changed judge as `field: "evalJudge"` with effect `record`: a parked run continues, never refuses. Judges run after the output and store nothing in the checkpoint. A manifest written before this change parses as having no judges, so adding a judge is recorded at the next resume rather than rejected as malformed.

## Related

[ADR-0060](0060-hitl-suspend-resume-primitive.md), [ADR-0090](0090-concurrent-fan-scheduling-and-whole-fan-projection.md). Issue #106.
