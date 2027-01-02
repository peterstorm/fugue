# ADR 0140: A tool that a model calls says what happens when it runs twice

## Status
Accepted (2026-12-30). Amends [0012](0012-tool-call-surface.md) and [0118](0118-an-effect-says-what-happens-when-it-runs-twice.md). Amended 2027-01-02 (#235): a tool that only reads also excludes the Response Cache, and FR-021 validation retry is disabled for effectful tools.

## Context

ADR-0118 makes every node say what a repeat of its effect does, and left out the tools a model calls. #70 asked for an audit of them.

A tool runs again more easily than a node. The loop is one node, so everything it did is done again when that node is retried: after an answer that is not valid JSON or does not fit the schema, after a rate limit in a late turn, after a crash. The model can also call a tool twice by itself. Measured on the code before this decision, a tool that refunds an order:

- was accepted without a word about its effect, and had no key to pass on;
- refunded again on every retry of the node;
- was skipped when the same request came again with a Response Cache: the stored answer said that the refund was made.

No DAG we know of has a tool with an effect yet, so requiring a declaration costs nobody a migration now.

## Options Considered

1. **Keep tools read-only by convention**, and do effects in a node after the loop. It is good advice, but nothing would notice a tool that breaks it.
2. **Make the declaration optional.** The tools that need it are the ones whose author did not think of it.
3. **Require it, as for a node.**

## Decision

Option 3.

- **Every `ToolDef` has `sideEffects`**: `none`, `reads`, `writes` or `external-call`. The last two carry `idempotencyKey` or `safeToRepeat`, never both. It does not compile without, and `tool()`, `createLlmWithToolsNode` and the loop refuse it at run time. Freshness extractors are not part of it: a tool has no place in the run's event log.
- **A declared key reaches the tool as `ctx.idempotencyKey`**, scoped to tenant, DAG, node, map item and tool. As in ADR-0118 the run is not in the scope. The runtime puts the DAG and the node on the context; the node id in a request is the caller's word, and two nodes that share a helper could give the same one.
- **The key is made from the input the model chose.** On a retry the model can word its call differently, so the key function should name the command by what identifies it, such as an order id, and leave free text out.
- **An unusable key does not fail the node.** The effect is not performed, and the model is told why, as with an invalid input. The run's observer hears of it as of a tool that threw. A node's key comes from the DAG's data, but here an empty id is the model's own mistake, which it can correct.
- **A node with a tool that writes or makes an external call does not use the Response Cache**, and refuses `computeCacheKey`. A cached answer would claim an effect that did not happen. Nodes whose tools only read are cached as before. The node copies its list of tools, so an effect cannot be added after this was decided.
- **A tool never sees the key of the node that runs it.** A hand-written node can have an effect of its own and also run a loop. Two effects with one key would be taken for one command.
- **The tool's span says what it does** and holds the key's digest, so a trace can be matched with the receiving system's log.
- **The declaration is not part of the behaviour manifest or the cache key.** The model does not see it, and stored outputs stay valid.

- **An `LlmClient` outside the framework runs its tools through `dispatchToolCallsWithSpans`**, which is exported for that. A tool in a list cannot be called without a cast.

## Consequences

- Every existing tool needs one line, `sideEffects: { kind: "none" }` or `{ kind: "reads", resource }`, before it compiles.
- The framework still does not deduplicate. That is part 2 of #108.
- A model that picks another order on the retry has given another command, and both take effect. For an effect that must happen once per request, let the model answer with what to do, and do it in a node.
- `crashMatrix` (ADR-0119) compares the keys of nodes, not of tools. An assertion on the fakes in `check` covers both.

## Verified by

- `packages/framework/src/__tests__/tool-effects.test.ts`: the same key over retries with a differently worded call; the node's own id wins over the request's; other keys for another tenant, DAG, node, map item and tool; the Response Cache per kind; every bad declaration refused in all three places.

## Amendment — only pure tools are cached or validation-retried (2027-01-02, #235)

**Status:** Accepted. Supersedes the decision bullet that nodes whose tools only read are cached as before.

A node with a `reads` tool also does not use the Response Cache: a cached answer would skip the read and return stale data. `createLlmWithToolsNode` computes `cacheable = !acts && !reads`, refuses `computeCacheKey` for any tool with an effect or a read, and caches only nodes whose tools are all `none`. The FR-021 validation retry (one resample when the model's final answer fails JSON/schema validation) is disabled whenever any tool has an effect (`writes` or `external-call`), because the retry reruns the whole tool loop; reads-only loops may still be resampled. Validation failures now classify as the retriable `llm-output-invalid` kind rather than `node-crash`.
