# PR 185 remediation — the owner team hears of a run that failed after review

- **Branch:** `fix/tell-approver-run-failed`; scope: every file of the change (31).
- **Review run:** `.claude/reviews/review-and-fix-runs/pr185-r1`. No criticals, no refuted criticals.
- **Policy publication:** `{"locator":"/home/peterstorm/dev/agentic/fugue-run-outcome/.claude/reviews/review-and-fix-runs/pr185-p1","runId":"pr185-p1","dispositionDigest":"1c54337ede8acd705c279fd1485643159a0847bd7344649dac513295dfd4f2c4"}`

## Advisory decisions

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The case is real. The notice, ADR and guide now say "reached a review", which holds when the card never arrived; telling the team is still right, so the condition stays. |
| code-reviewer-2 | accepted | The data table now says an author's or downstream message is sent as written and may hold personal data. |
| silent-failure-hunter-1 | accepted | The line now holds the whole error, the DAG and the owner team: nothing sends this notice again. |
| silent-failure-hunter-2 | accepted | The lost-reply window is documented in the code, the ADR and the guide. Resending on a terminal run would send duplicates. |
| pr-test-analyzer-1 | accepted | The corrupt-checkpoint test now asserts the notice, and a resume that throws past its port has a case. |
| pr-test-analyzer-2 | accepted | A retry wrapper rooted in a rejection is now pinned at 403 and not counted. |
| type-design-analyzer-1 | accepted | The notice's kind now excludes rejected, so a second builder that forgets the check does not compile. |
| type-design-analyzer-2 | deferred | A brand on the answer would guard against a second construction site; there is one, and a property test with a canary covers it. |
| type-design-analyzer-3 | accepted | The fixture now ties each key to its phase. |
| comment-analyzer-1 | accepted | Same fix as code-reviewer-2. |
| comment-analyzer-2 | accepted | The ADR now says the resumed slice is faked. |
| comment-analyzer-3 | accepted | The guide names both log lines and the cases that log nothing. |
| comment-analyzer-4 | accepted | The header now excludes a reviewer's rejection. |
| architecture-tech-lead-1 | accepted | The framework now exports isGatePhase, derived from its own list, and the host asks it. |
| architecture-tech-lead-2 | accepted | The cheaper option: the case is stated in the ADR and the card's words hold for it. A delivery fact on the run record would change the stored format for a rare case. |
| code-simplifier-1 | accepted | One return instead of two. |
| code-simplifier-2 | accepted | Same fix as architecture-tech-lead-1. |
| code-simplifier-3 | accepted | setup takes an executor, and the test reads as its one difference. |
| code-simplifier-4 | accepted | The fixtures keep their own names. |

## Validation

Typecheck, lint, docs check, all host, framework and script tests, then the Change Gate against `HEAD`.
