# PR #170 remediation

- Branch: `feat/api-revision-74`. Scope: every file changed against `origin/main`.
- Review run: `pr170-r1` under `.claude/reviews/review-and-fix-runs`, seven reviewers. One critical finding, upheld by two verifiers; the third, the security lens, was uncertain because there is no security consequence.
- Policy publication: `{"locator":"/home/peterstorm/dev/agentic/fugue-api-revision-74/.claude/reviews/review-and-fix-runs/pr170-p1","runId":"pr170-p1","dispositionDigest":"3e0aaef9da5577f22af9e0029d0c847fdf6257d7751c158750c56cf8251d196b"}`

## The critical defect

The change said that idempotency keys come from the run id. They do not: ADR-0118 leaves it out on purpose. A reader who believed it could expect a new run to repeat an effect that the receiver then drops as a duplicate.

Surviving critical: `comment-analyzer-1`, repaired.

Declared Repair Group `group.resume-reason`:

- Root cause: the reason for the `resume.runId` rule was written without reading how keys are derived.
- Invariant: the documentation of `resume` gives the reason the code has. Records and a map's finished items are looked up under the run id; idempotency keys do not depend on it.
- Siblings: the option's doc and the refusal in `run-dag.ts`, ADR-0130, the changelog and the test title. All are repaired.
- Check: `project:framework-test`.
- Historical RED: with the old message, "refuses another run's checkpoint before any node runs" fails.

The rule itself stays: a mismatch is refused.

## Advisories

| pr-test-analyzer-1 | accepted | Conditional edges and a supplied job are both tested. |
| pr-test-analyzer-2 | accepted | An example whose code-unit and locale orders differ is pinned. |
| pr-test-analyzer-3 | accepted | The recorded keys are compared with sha256DedupKey over the expected transitions. |
| type-design-analyzer-1 | dismissed | A structural type would state retriabilityOf's classification a second time, and fan-child-failed follows its child's error at any depth. The guard asks retriabilityOf itself, and the checkpoint parser asks it again on every read. |
| type-design-analyzer-2 | accepted | The option's doc says that runId is the caller's statement about the checkpoint, not proof of it. A checkpoint value that carries its run is a larger change with no caller. |
| type-design-analyzer-3 | dismissed | The grammar belongs to the adapter: the file journal has one, Redis takes any string. The journal parses the key and refuses a bad one permanently, and no caller has to supply a keyer any more. |
| comment-analyzer-2 | accepted | ADR-0021 now says that the id must match. |
| comment-analyzer-3 | accepted | The test header names the kernel's default key and its file. |
| comment-analyzer-4 | accepted | The comment says code-unit order. |
| architecture-tech-lead-1 | accepted | The constructor keeps capability and change only, with a property over richer entries. |
| code-simplifier-1 | accepted | Same as comment-analyzer-3. |