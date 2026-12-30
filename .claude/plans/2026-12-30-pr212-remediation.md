# PR #212 remediation

Branch `fix/anthropic-structured-output`. Source review: `run.pr212-r1`, all seven reviewers over the whole branch. No criticals; 16 of 21 advisories are accepted, the rest deferred. Policy: `run.pr212-p1`. No Change Gate exceptions.

| Finding | Decision | Reason |
|---|---|---|
| code-reviewer-1 | accepted | Schemas are rendered from their input side (zodToWrittenSchema), with tests for stringbool, transforms and pipes; the ADR says what the translation promises. |
| code-reviewer-2 | deferred | The step functions share the state that the closures of runCompose shared before. A pure state value would be a redesign of compose, not part of this fix. |
| silent-failure-hunter-1 | accepted | model_context_window_exceeded is a named, non-retriable stop. |
| silent-failure-hunter-2 | accepted | A tool call instead of text is named, with the stop reason and the body. |
| silent-failure-hunter-3 | accepted | The crash carries the stack. |
| pr-test-analyzer-1 | accepted | A tuple with a rest is in the table. |
| pr-test-analyzer-2 | accepted | A span test asserts the token cap, temperature and finish reason. |
| pr-test-analyzer-3 | accepted | One test case per wording. |
| type-design-analyzer-1 | accepted | formatRefusalOf returns the message or undefined. |
| type-design-analyzer-2 | accepted | The parameter is the SDK union plus the two reasons that it does not know. |
| type-design-analyzer-3 | deferred | The tool-call case is reported by name now. A discriminated TurnResult also changes the OpenAI client; it goes with architecture-tech-lead-1. |
| type-design-analyzer-4 | deferred | The step functions share the state that the closures of runCompose shared before. A pure state value would be a redesign of compose, not part of this fix. |
| comment-analyzer-1 | accepted | Reworded. |
| comment-analyzer-2 | accepted | Reworded. |
| comment-analyzer-3 | accepted | Added. |
| comment-analyzer-4 | accepted | Reworded. |
| comment-analyzer-5 | accepted | Reworded. |
| architecture-tech-lead-1 | deferred | Sharing the reader and the input-side rendering with the OpenAI client is the next change; it touches another provider. |
| architecture-tech-lead-2 | accepted | As silent-failure-hunter-2, with one shared constructor for unusable content. |
| architecture-tech-lead-3 | deferred | The step functions share the state that the closures of runCompose shared before. A pure state value would be a redesign of compose, not part of this fix. |
| code-simplifier-1 | accepted | The plan is made once and passed on. |
