# ADR-0118: An effect says what happens when it runs twice

## Status
Accepted (2026-12-22). Amended by [0140](0140-a-tool-says-what-happens-when-it-runs-twice.md).

## Context

A node can run again after its effect happened: a retry after a timeout, or a resume after a crash. A `writes` or `external-call` node could declare `sideEffects.idempotencyKey`. The framework evaluated it, put it on the span and failed the node if it threw, but never gave it to the node. The author had to compute it again in the body and remember to send it. Nothing noticed when they did not, and nothing asked for a key at all. The declaration read as protection it did not give.

## Options Considered

1. **Pass the author's string as it is.** Two tenants, or two nodes, that name the same invoice would share a key, and the second effect would silently not happen.
2. **Derive the key from run id and node id**, with no declaration. It covers retries and resumes, but the same request sent twice is two runs, and charges twice.
3. **Scope the author's string.** The author names the command; the framework adds what keeps commands apart.

## Decision

Option 3.

**The node receives the key** as `ctx.idempotencyKey`. The type of a node carries its side-effect profile, so the field exists exactly when a key is declared. Where the type cannot tell, as in a node written inline in `defineDag`, the key may be `undefined`.

**Every effect declares one of two things**: `idempotencyKey`, or `safeToRepeat` with the reason. The types refuse both, and `defineDag` refuses neither and both. The factories' types also refuse neither; a hand-written node typed with the full `SideEffectProfile` can leave it out, because the exemption for model calls is not tied to the node's kind by type.

**`external-call` is held to the same rule as `writes`.** A charge or an email is as harmful to repeat as a row insert, and a pure lookup is `reads`. LLM nodes are exempt: a repeated model call costs money, which the budget covers, and changes nothing. The type of a node the LLM factories build has no place for a key, since no provider call would carry it. Tools that a model calls have their own declaration (ADR-0140).

**The scope is tenant, DAG, node, and inside a map the map node and item index.**

- The host sets the tenant through `idempotencyNamespace` on the context. Library callers that serve several tenants set it themselves.
- A child of a map runs under the child DAG's id, so the parent's id is part of the scope. Two DAGs that map over the same child do not share keys.
- The item index keeps two equal items apart: two identical payments in one list are both made. The price is that an item at another position, in a later run or after a reroute, has another key.
- The scope of an item is part of the context its nodes see, so a DAG that an item runs with that context has a key per item as well.
- The run id is not in the scope, so a request sent twice acts once. The execution epoch is not either: a reviewer who reroutes to an earlier node starts a new one, and the same command must still act once.

**The key is a SHA-256 digest** of the scope and the string: 64 characters, unambiguous, and free of the author's data. The span attribute holds the same digest, so a trace can be matched with the receiving system's log.

**An unusable key fails the node before it runs**, without a retry, and is reported as `node-error` like every other failure.

## Consequences

- An existing DAG with an undeclared effect stops loading, with a message that names both options.
- The framework still does not deduplicate. If the receiving system ignores the key, the effect happens twice. Storing a claim before the effect, replaying a settled one and parking an unknown one is part 2 of #108.
- A node that runs again with the same key but a different request, such as a corrected amount after a reroute, is the receiving system's to refuse; most do. The key function should name everything that makes it a different command.
- A renamed DAG or node, or a changed key function, gives new keys. The behaviour manifest (ADR-0116) refuses a resume after a rename but cannot see into a function, so a changed key function needs runs in flight to finish first.
- #68 can rely on every write in a resumable DAG having made this choice.

## Related

[ADR-0075](0075-composite-checkpoint-node-key-encoding-with-canonical-folding.md), [ADR-0086](0086-root-owned-mapped-child-execution.md), [ADR-0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md). Issue #108.
