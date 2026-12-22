# PR #115 remediation, round 1

- Branch: `feat/replay-recorded-runs`. Scope: the whole pull request at `c201d113`.
- Review run: `.claude/reviews/review-and-fix-runs/standalone-review-20261222T133127Z-pr115`
- Policy run: `.claude/reviews/review-and-fix-runs/pr115-r1-policy`, digest `4da7bcb2f8e4522dd3ccc58f278258c7f5a0fab68962b56b5a5f7b2d41524889`
- Refuted findings: none. The panel upheld all eight critical findings on every lens.

## Critical findings (declared)

### `code-reviewer-1`, `architecture-tech-lead-2`: repaired, group `group.declared-effects-first`
- Root cause: a node was classified by its declared model before its declared side effect, so a hand-written model node that reads or writes was run.
- Invariant: a node that declares a read or a write never runs in a replay unless `rerun` names it.
- Repair: `reachOf` checks reads and writes first, for a map's children too.
- Siblings: none. `reachOf` is the only classification.
- Check: `project:framework-test`. Historical RED: "never runs a hand-written model node that reads / writes" fails on the reviewed code.

### `code-reviewer-2`, `pr-test-analyzer-1`, `type-design-analyzer-1`, `comment-analyzer-1`, `architecture-tech-lead-1`, `code-simplifier-1`: repaired, group `group.map-steps-compared`
- Root cause: the resource check compared only the map node's own manifest entry, which is the same for every map.
- Invariant: a map is answered from the recording only when every step, edge and schema inside it is what it was.
- Repair: `reachedBy` compares the whole map manifest, apart from the width limit.
- Siblings: none. No other check reads the manifest by node.
- Check: `project:framework-test`. Historical RED: "does not answer for a map once a step inside it changed" fails on the reviewed code.

## Advisories

- `code-reviewer-3`: accepted. replayRun sets cache to undefined, so a bag held in a variable cannot bring one in. Tested.
- `silent-failure-hunter-1`: accepted. The result has judges (none, passed, failed, not-evaluated) and judgeResults with the reasons. Tested for each verdict.
- `silent-failure-hunter-2`: accepted. Without a manifest, a node that reaches outside ends the replay as unrecorded. Tested and documented.
- `pr-test-analyzer-2`: accepted. A test parses a checkpoint with __behaviourChanges, checks changedMidRun, and checks that the model is asked.
- `type-design-analyzer-2`: accepted. The duplicate input field is gone: the replay reads the input from the recorded outputs, so the two cannot disagree.
- `type-design-analyzer-3`: accepted. Same as code-reviewer-3: cache is dropped at runtime.
- `type-design-analyzer-4`: accepted. Same as silent-failure-hunter-1: a judge that could not run is not-evaluated.
- `comment-analyzer-2`: accepted. The ADR names the nodes that end a replay: reads, writes, other external calls, changed maps and tool loops.
- `comment-analyzer-3`: accepted. The code now stops without a manifest, and the ADR and guide say so.
- `comment-analyzer-4`: accepted. Same as code-reviewer-3: the comment is now true at runtime.
- `comment-analyzer-5`: accepted. The comment says that the last node to start may have failed.
- `comment-analyzer-6`: accepted. A node that changed while parked has its own reason. Tested.
- `comment-analyzer-7`: accepted. Reworded: it is not known whether the old or the new settings gave the output.
- `architecture-tech-lead-3`: accepted. NodePlan is a union of run, ask, run-items and recorded, each holding the node it applies to; the plan names the runners of a map.
- `architecture-tech-lead-4`: accepted. Same as silent-failure-hunter-2.
- `code-simplifier-2`: accepted. Same as architecture-tech-lead-3: no plan holds a field that is ignored.
- `code-simplifier-3`: accepted. toolsAnswer stands beside outsideAnswer.
- `code-simplifier-4`: accepted. One PROMPTS constant holds the default prompts.

## Also changed

- `RecordedRun` and `parseRecordedRun` are now `RunRecording` and `parseRunRecording`: the host already has a branded `RecordedRun` with another meaning, guarded by a lint rule. Neither name has shipped.

## Validation

Full sharded suite, types, lint, docs checks, and the Change Gate with `--fix`.

Change Gate exception, `fix-proof` (undecided): taking the repair back also takes back the rename to `parseRunRecording`, so the test file cannot be loaded and no failing test is named. The same tests were run by hand on the reviewed code with only the names mapped back: 9 fail, among them both Historical RED cases, and the 16 others pass.
