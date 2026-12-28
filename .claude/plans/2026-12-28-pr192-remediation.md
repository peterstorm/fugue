# PR #192 remediation

Branch `test/delegated-cutoffs`. Source review: `pr192-r1` (all seven reviewers, the whole branch). No critical findings. Of the 10 advisories, nine are accepted and one is dismissed.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The changelog says that a brand new key can get a 401 for up to 30 seconds after the last fetch. |
| silent-failure-hunter-1 | accepted | The trade-off is recorded in the changelog and the verifier header. Telling the cooldown apart would let any caller keep raising the false outage by keeping the cooldown running. |
| silent-failure-hunter-2 | dismissed | The two rejections already log different reasons: "no applicable key found in the JSON Web Key Set" for a wrong key set, "signature verification failed" for a forged signature. An error-level line for the first would bring back the false alarm any caller can raise. |
| comment-analyzer-1 | accepted | The setup sentence names E2E_TENANT_ID and where oid and upn come from. |
| comment-analyzer-2 | accepted | The header states what follows from the cooldown. |
| comment-analyzer-3 | accepted | The cell says 401 and names the versions that answered 503. |
| architecture-tech-lead-1 | accepted | The defect is real, and the Bot verifier had it too. Both now share joseFaultKind, which decides an error of jose by its code alone; a property test covers every jose error with any message. |
| code-simplifier-1 | accepted | The column is a boolean and the loop is gone. |
| code-simplifier-2 | accepted | signForeign is shared by both tests. |
| code-simplifier-3 | accepted | The older test says what it tests: the published key is named, the signature fails. |

Disposition publication (`pr192-p1`):

```json
{
  "locator": "/home/peterstorm/dev/agentic/fugue-delegated-cutoffs/.claude/reviews/review-and-fix-runs/pr192-p1",
  "runId": "pr192-p1",
  "dispositionDigest": "32e1ac476cc31d494621bc09708bcdc2b38195897d6308d2b70ecc35526390f3"
}
```

## Validation

- The change gate (`change-check --base HEAD`): lint, typecheck, affected tests, mutation.
- The full host suite, `check:docs`.
