# ADR 0151: Exhaustive router mode

## Status
Accepted (2027-01-02, issue #257). Amends [0015](0015-conditional-edges.md) and [0016](0016-structural-match-predicates.md).

## Context

`defineRouter` always wires predicate cases plus a required `default` branch.
That is right when cases are predicates over an open value, but a classifier
whose output is a closed `z.enum` has no value left for the default: every
branch is known, and adding an enum value should force a routing decision rather
than silently taking a fallback.

## Decision

1. **`defineRouter` gains `exhaustive: true`.** The classifier's `outputSchema`
   must be a `z.enum(...)` of strings. `ExhaustiveRouterCases<O>` maps every
   string literal of `O` to `{ to }`, so TypeScript requires one case per enum
   value. Exhaustive configs declare `default?: never`; a default passed through
   a cast is refused at definition time with a `DagDefinitionError`.
2. **The helper validates coverage before building the DAG.** It refuses a
   missing or extra case, a non-enum classifier, and a case carrying `when` or
   `whenPredicate`. Each case becomes a conditional edge labelled by its enum
   value (version 1, check `value === label`); no default edge is emitted.
3. **The validator enforces the same shape for authored DAGs.** `DagDef`
   carries `exhaustiveRouters?: Record<nodeId, readonly string[]>` as authoring
   metadata. `validateDagShape` requires every listed node to have a `z.enum`
   output schema, metadata matching its enum values exactly, no default edge,
   and conditional out-edge labels covering every enum value exactly once.
   Else-totality (`missing-default-edge`) is waived only for those nodes. A
   runtime no-match on an exhaustive router remains a `predicate-malformed`
   defense-in-depth outcome.
4. **The manifest treats exhaustive routing metadata as derived.** The
   behaviour manifest excludes `DagDef.exhaustiveRouters` because the node's
   output schema and the labelled edges already determine the same routing
   contract.

## Consequences

- An enum classifier's routing is checked at compile time and module load; the
  fallback handler is gone.
- Raw `defineDag` conditional edges still require a default edge. Only a node
  whose cases exhaust a `z.enum` output may omit it.
- Adding an enum value to an exhaustive classifier's schema requires adding its
  case; the new labelled edge changes the DAG fingerprint as any routing change
  does.
