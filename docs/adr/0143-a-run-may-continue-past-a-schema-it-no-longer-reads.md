# ADR 0143: A run may continue past a schema it no longer reads

## Status
Accepted (2026-12-31). Amends [0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md) and [0120](0120-a-dag-version-is-compared-with-the-deployed-one-before-the-deploy.md). Amended 2027-01-02 (#233): a changed `inputSchema` also marks the node's stored output outdated. Amended 2027-01-02 (#238): a pure enum widening of an input or output schema is recorded with `widening: "enum"` and does not mark stored outputs outdated.

## Context

ADR-0116 refuses a parked run when any node's input or output schema changed. It asks only what changed, not how far the run had come, and it said the refusal could be loosened later.

It turned out to be too strict where runs wait longest. A run reads a pull request, asks somebody whether to merge it, and merges. Adding a field to what the first step returns refused every open question, although that step was done, the question had been asked, and only the merge was left. The person who then says yes gets a failed run.

## Decision

- **A schema counts for as long as something can still read what it describes.** A changed `input` is recorded instead of refused once its node's wave is over. A changed `output` is recorded once the waves of all its readers are over.
- **How far a run came is read from its checkpoint, in whole waves.** The wave of a waiting review is over: its nodes ran, and only the decision is missing. A wave that is running, retrying or parked is open, also for the nodes in it that finished.
- **The output node never counts as read, nor does a node without readers.** The run returns those outputs, so the caller still reads them.
- **Everything else refuses as before**: topology, node kind, gates, side effects, confidence, and all of a map's own fields. A map saves its children's outputs apart from its own, and a reroute can bring those back.
- **The checkpoint remembers which stored outputs are outdated, and a reroute may not have one read.** A reroute keeps the outputs from before the wave it goes to. When a node that runs again, or a predicate that is decided again, would read an outdated one, the run fails and the message names the node that returned it. An output stops being outdated when its node runs again, or when the schema is back at the one it was written under, as after a rollback. A branch that was not taken stored nothing, so it has nothing outdated.
- **A resume and `fugue diff --runs` use the same function**, so they cannot disagree. Without `--runs`, `fugue diff` answers for a run that may still read everything.

## Amendment — a changed input schema marks the stored output outdated (2027-01-02, #233)

**Status:** Accepted. Refines the outdated-outputs bullet above.

`outdatedOutputsAfter` (`packages/framework/src/dag-runtime/settled-nodes.ts`) marks a stored output outdated when either the node's `input` or its `output` schema changed, since the output was produced under the old input contract too. It still skips a node that stored nothing and clears the mark when the schema returns to the one it was written under.

## Amendment — a pure enum widening is recorded, not refused (2027-01-02, #238)

**Status:** Accepted. Refines the schema-change refusal above; the narrow rule for adding an enum literal is in [0149](0149-host-dx-wire-contract-ceremony-free-boot-and-widened-enums.md).

A leaf manifest now stores `widenable: { input, output }`, trees derived from each schema where a `z.enum` becomes its sorted literal set and other constructs keep their structural identity. A changed `input` or `output` whose stored and live trees prove that every difference is an enum whose option set grew (at the top level or nested) is recorded with `widening: "enum"` instead of refused. Narrowing an enum, a new field, another type change, or any other constraint change still refuses. Manifests written before this change have no `widenable` trees and prove nothing, so they keep refusing. `outdatedOutputsAfter` treats a change carrying `widening: "enum"` as not marking a stored output outdated: the old literal is still valid in the new enum.

## Consequences

- A review stays open across most changes to the steps before it. A change to what the reviewed node itself returns still refuses, because the next node reads that.
- The run's record has the changed schemas, as it has a changed model or prompt.
- A reroute can fail a run where it could not before. Before, that run was refused as soon as it resumed.
- A reroute runs nodes again on what was stored: the request, and outputs whose schemas did not change. A node checks its input as always, so after a changed `input` the run can fail there with a validation error.
- An eval judge gets all outputs of the run without a schema. It can see an outdated one.
- `resumeContractHash` is unchanged. Somebody who drives a `Checkpointer` compares one hash, and a hash does not know how far a run came.
- An older framework version does not read which outputs are outdated. When only the framework is rolled back, not the DAG, a run that already continued has no guard on a reroute.

## Considered and rejected

- **Check each stored output against the new schema.** An output that still fits says nothing about what the changed code means by it, and ADR-0116 already chose the declared contract over the data.
- **Count single nodes instead of waves.** It would accept slightly more in a wave that failed halfway, and it would have to follow which results of an open wave are kept.
- **Refuse the reroute and keep the review open.** The reviewer would have to learn of it in Teams, Telegram and over HTTP. An unknown target fails the run in the same way today.

## Verified by

- `packages/framework/src/__tests__/settled-nodes.test.ts`: each phase; the run that waits to merge; what still refuses; the reroutes; and, over generated DAGs, gates, changes and reroutes, that neither a node that runs after the resume nor the caller is given an output of the old version. Also since #238: an enum-only widening is accepted without marking stored outputs outdated, while a narrowing or a new field still refuses.
- `packages/framework/src/__tests__/behaviour-manifest.test.ts`: the stored and live `widenable` trees, the widening marker, nested enum widening accepted, and an older manifest proving nothing.
- `packages/framework/src/__tests__/cli/diff.test.ts`: `fugue diff --runs` answers what the resume then does.
