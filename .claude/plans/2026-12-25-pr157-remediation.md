# PR #157 remediation: Teams review channel and card edits

- **Branch:** `test/live-teams-checks`. **Scope:** the whole PR (`all`).
- **Review run:** `.claude/reviews/review-and-fix-runs/pr157-r1`. No criticals, so none refuted and no repair group.
- **Policy publication:** run `pr157-p1`, digest `53e860a23bfaac931fd8966b062eac4b079b00f6a1c030193da023d56263bdd1`.

## Advisory decisions

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The renewal write is unconditional after a read; a guarded write and a retry from the create close both interleavings. |
| silent-failure-hunter-1 | accepted | The failed lookup reads as licensed; the lookup becomes its own assignment so set -e stops the script. |
| silent-failure-hunter-2 | accepted | A token failure on the edit path is logged nowhere with its cause. |
| silent-failure-hunter-3 | accepted | A dropped removal would leave a dead review channel with no trace. |
| silent-failure-hunter-4 | accepted | encodeURIComponent sits outside the connector's try, so its Result boundary can throw; it moves inside. |
| pr-test-analyzer-1 | accepted | The adapter's error arms decide whether Bot Framework retries and have no test. |
| pr-test-analyzer-2 | accepted | The compare-and-delete is load-bearing and no test tells it from a plain delete. |
| type-design-analyzer-1 | accepted | Same defect as code-reviewer-1, same fix. |
| type-design-analyzer-2 | deferred | A trusted-URL brand belongs on every conversation reference, stored ones included, not on this one type; the only production adapter checks it today and a test pins that no token is fetched for a foreign host. |
| type-design-analyzer-3 | accepted | An empty replyToId would PUT to a URL that names no message; it is parsed to a branded non-empty id. |
| comment-analyzer-1 | accepted | Stale statement about who may approve. |
| comment-analyzer-2 | accepted | Stale statement about who may approve. |
| comment-analyzer-3 | accepted | The comment does not name the accounts it adds. |
| comment-analyzer-4 | accepted | An upgraded host keeps whatever channel the old code stored last; operators need the way out. |
| comment-analyzer-5 | accepted | The host acts on no channel deletion at all. |
| comment-analyzer-6 | accepted | The edit is best-effort and the doc should say what an open card after a decision means. |
| comment-analyzer-7 | accepted | The antecedent is wrong. |
| comment-analyzer-8 | accepted | tenant.json is not read. |
| comment-analyzer-9 | accepted | The employee is added to the team too. |
| architecture-tech-lead-1 | accepted | Same defect as code-reviewer-1, same fix, with an add-versus-remove interleaving test. |
| architecture-tech-lead-2 | deferred | Needs the posted message id stored per run and gate and an update on every decision channel: a feature with its own persistence, not a repair. The limitation is documented. |
| code-simplifier-1 | accepted | An exhaustive match makes a new outcome choose at compile time. |
| code-simplifier-2 | accepted | Three states are folded and unfolded for nothing. |
| code-simplifier-3 | accepted | The read-and-parse rule is written twice, and the guarded renewal needs the raw value too. |

## Fixes

- A claim writes only by atomic create or by a swap guarded on the bytes it read, and starts over (three tries) when the key changed.
- The connector builds its URL inside its error boundary; a failed card edit is logged with its cause.
- A removal that names no team is logged. The clicked message's id is parsed and branded.
- Docs say who may approve, what an upgrade keeps, and what an open card after a decision means.

## Validation

Host suite in three shards, `tsc`, `bun run lint`, `bun run check:docs`, `bun run test:scripts`, Loom's change gate.
