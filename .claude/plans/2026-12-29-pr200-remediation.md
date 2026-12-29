# PR #200 remediation

Branch `fix/trace-content`. Source review: `run.pr200-r1`, all seven reviewers over the whole branch. Two criticals, both upheld by the three verifiers. Of the 27 advisories, 26 are accepted and one is dismissed.

## Criticals

| Finding | Status | Repair group |
|---|---|---|
| pr-test-analyzer-1 | repaired | group.filtered-text |
| comment-analyzer-1 | repaired | group.where-the-message-is |

- **group.filtered-text.** Root cause: the gate's tests used a filter that withholds, passes or throws, and for those the filter's result and the original text cannot be told apart. Invariant: what the gate lets through is the filter's result. A property test and a run over the framework's span writers use a filter that changes the text. With the gate changed to return the original text, both fail (tried by hand). Siblings: none. Check: `project:framework-test`.
- **group.where-the-message-is.** Root cause: the documents generalised from server faults, the only failures whose message the host logs. Invariant: the documents say per kind of failure whether the message is logged, returned or not kept. Siblings: ADR-0136 and the changelog, repaired with it. Check: `project:framework-test`, which pins the kind that every failed span still carries.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | The three documents now say which messages are logged, returned to the caller, or not kept. |
| code-reviewer-2 | accepted | The metadata strings are listed per framework event, so an application event has none that pass. |
| code-reviewer-3 | accepted | An exception keeps its keys and reads [redacted], so Application Insights gets no made-up stack. |
| code-reviewer-4 | accepted | The card pattern leaves the digits of a fraction that starts with 0. alone; a test keeps the JSON of a score valid. |
| code-reviewer-5 | accepted | The background finalize path marks the span with finalize-failed. |
| silent-failure-hunter-1 | accepted | Same repair as the critical comment-analyzer-1. |
| silent-failure-hunter-2 | accepted | The gate warns the first time a filter throws, without the text; the scrubber is a loop, not a recursion. |
| pr-test-analyzer-2 | accepted | Both arms assert ai.error.kind. |
| pr-test-analyzer-3 | accepted | A test names the four attributes literally. |
| pr-test-analyzer-4 | accepted | The score is asserted for a failed judge and its absence for a crashed one. |
| pr-test-analyzer-5 | accepted | A list with one string the filter fails on is tested, beside one that passes. |
| type-design-analyzer-1 | accepted | FailureKind is a union, so a message does not compile as a kind. |
| type-design-analyzer-2 | accepted | markSpanFailed is the one way to fail a node or run span, and requires the kind. |
| type-design-analyzer-3 | accepted | Scoped to (event name, key) pairs. |
| type-design-analyzer-4 | accepted | Link attributes are gated as event attributes are, and a field that is not listed does not reach an exporter. |
| type-design-analyzer-5 | accepted | composeFilters now says that the composition must be idempotent and that parts do not guarantee it. Repeating it to a fixed point would never end for a filter that adds text. |
| type-design-analyzer-6 | accepted | TracingHandle.contentFilter is the value to build run contexts with, and the config says what a run filter does not cover. |
| comment-analyzer-2 | accepted | The header names the places the gate covers and what passes. |
| comment-analyzer-3 | dismissed | The span carries the SHA-256 digest of the author key (idempotency-key.ts, scopedKey), not the key. The comment and the docs now say so. |
| comment-analyzer-4 | accepted | The path now sets the kind. |
| comment-analyzer-5 | accepted | LLM enrichment and a traced capability are driven too, and the comment lists the writers. |
| architecture-tech-lead-1 | accepted | As type-design-analyzer-6. |
| architecture-tech-lead-2 | accepted | The gate returns a new object with every field named; a test inspects it for the withheld text. |
| architecture-tech-lead-3 | accepted | As type-design-analyzer-5. |
| architecture-tech-lead-4 | accepted | withContentGate is exported and documented for a pipeline without initTracing. |
| code-simplifier-1 | accepted | One markSpanFailed for both. |
| code-simplifier-2 | accepted | As type-design-analyzer-1. |

Disposition publication (`run.pr200-p1`):

```json
{
  "locator": "/home/peterstorm/dev/agentic/fugue-trace-content/.claude/reviews/review-and-fix-runs/run.pr200-p1",
  "runId": "run.pr200-p1",
  "dispositionDigest": "db7ee1df9a5a7a5c90f8b14bd486acdcc7d7b1c2534d559c28f6437db3c71293"
}
```

## Validation

- The change gate (`change-check --base HEAD --fix`): lint, typecheck, affected tests, mutation, fix proof.
- The full framework and host suites, `check:docs`.
- A real host with a fake model and fake backends, in all three modes.
