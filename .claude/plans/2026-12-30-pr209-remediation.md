# PR #209 remediation

Branch `feat/tool-effects`. Source review: `run.pr209-r1`, all seven reviewers over the whole branch. No criticals. Of the 21 advisories, 20 are accepted and 1 dismissed.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| silent-failure-hunter-1 | accepted | A refused key reports the same tool.error sub-span as a tool that throws; a test reads it from the observer. |
| pr-test-analyzer-1 | accepted | A toolUseLoop test: refused with a validation error before the provider is asked. |
| pr-test-analyzer-2 | accepted | A test with one reading and one refunding tool: both requests act and nothing is cached. It fails when some becomes every. |
| type-design-analyzer-1 | accepted | The node copies its tools and their sideEffects once and uses the copy everywhere; a test adds a tool afterwards. |
| type-design-analyzer-2 | accepted | The runtime puts the running node on the context and tool keys use that; the request id counts only outside a DAG, and its doc says so. |
| type-design-analyzer-3 | dismissed | ToolDef and tool() already tie the context to the declaration, and an inline literal gets never for both parameters, so it cannot be used without an explicit false annotation. A brand would refuse every correctly typed ToolDef literal to stop that one case. |
| type-design-analyzer-4 | accepted | A none or reads profile with a key or a reason is refused at run time, for nodes and tools. |
| comment-analyzer-1 | accepted | The doc says what the id is for, now that the key no longer depends on it inside a DAG. |
| comment-analyzer-2 | accepted | Header and changelog carry the condition. |
| comment-analyzer-3 | accepted | The doc of idempotencyKey says it. |
| comment-analyzer-4 | accepted | ToolContext states the scope and the condition. |
| comment-analyzer-5 | accepted | Comment corrected. |
| comment-analyzer-6 | accepted | The glossary names the exemption. |
| comment-analyzer-7 | accepted | The guide says that renaming a tool changes its keys. |
| architecture-tech-lead-1 | accepted | As type-design-analyzer-2. |
| architecture-tech-lead-2 | accepted | The tool context is built from property descriptors, so the own key is not read; a crashMatrix test covers it. |
| architecture-tech-lead-3 | accepted | As type-design-analyzer-1. |
| architecture-tech-lead-4 | accepted | dispatchToolCallsWithSpans is exported with its two types, and the ADR names it as the way for other clients. |
| code-simplifier-1 | accepted | One predicate, isEffect. |
| code-simplifier-2 | accepted | Both tests use the shared configuration. |
| code-simplifier-3 | accepted | Both files use the shared lookupTool. |

## Change Gate

The gate measures every function in a touched file, so the long functions in `run-node.ts`, `llm-with-tools.ts` and `metered-llm.ts` are split into named steps. The calls and their order are unchanged. Its mutation step led to tests for the direct refusals of `runNodeShared` (among them a broker that throws in `provides`) and for the field a refused model request names. No exceptions.

## Fix Review `run.pr209-r2`

Two criticals, upheld by all three verifiers, on one line that the first round's fix wrote. No advisories.

| Finding | Decision | Repair group |
|---|---|---|
| code-reviewer-1 | repaired | group.tool-copy |
| silent-failure-hunter-1 | repaired | group.tool-copy |

- Root cause: the node copied each tool with an object spread, which leaves out inherited members, so a tool written as a class lost `run`. The call failed inside the loop and the run could still succeed.
- Invariant: a copied tool has every member of `ToolDef`, inherited or own, and `run` is called on the original object.
- Sibling: `tool()` in `packages/framework/src/llm/tools.ts` spread its argument too, also in released versions. Both now use `copyTool`, and the declared effect is checked on the copy.
- Check: `project:framework-test`. Historical red: the two tests under "a tool written as a class" fail with the spread.
