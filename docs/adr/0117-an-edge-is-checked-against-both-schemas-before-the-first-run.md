# ADR-0117: An edge is checked against both schemas before the first run

## Status
Accepted (2026-12-22).

## Context

Nothing compared a node's output schema with the input schema of the node it feeds. An edge from `{ total: string }` to `{ amount: number }` passed `tsc`, `defineDag` and `fugue lint`, and failed on the first run with `input validation failed`. Lint checked the keys of a fan-in, not their values.

## Options Considered

1. **Types on `defineDag`'s edges.** Zod's inferred types would have to survive the record of nodes and the shape helpers, a generated or dynamic DAG has no literal types, and the message is a wall of generics.
2. **Compare rendered JSON Schema**, as the issue proposed. Rendering evaluates computed defaults, throws on legal schemas and loses what decides the answer: dates, coercions, transforms and the difference between a schema's input and output (ADR-0116 rejected it for the same reasons).
3. **Compare the Zod definitions**, the producer's output form with the consumer's input form.

## Decision

Option 3, as a pure function (`packages/framework/src/shared/schema-fit.ts`) with three answers.

- **`compatible`**: every value the producer returns is accepted.
- **`incompatible`**: at least one is refused, with the path and the reason. The line is TypeScript's: a wrong type, a missing key, a possible `null` or `undefined`, a value outside an enum.
- **`unknown`**: only a parse can tell. A refinement, bound, format or transform the producer does not share, `z.custom`, `z.instanceof`, an intersection, a coerced input. It never blocks.

**`defineDag` throws only when every value is refused.** Such an edge has never carried a value, so refusing it cannot break a path that has ever worked. A DAG whose broken branch no run has taken did work, and now stops loading. When only some values are refused, the DAG may work in practice, so `fugue lint` reports it as `edge-schema-mismatch` and the host still boots. This answers the issue's question about rolling the check out: no release with a softer rule is needed.

**Where it runs.** Every edge: a sole source delivers its bare output, two or more a keyed object in which a source that did not run is `undefined`. What counts is whether the source ran, not the kind of its edge: a router that always runs always arrives, and a node behind a router may not, even over an unconditional edge. The check lists the sets of nodes a run can activate, with the runtime's own functions (`packages/framework/src/shared/topology.ts`), and takes every branch of a router as possible, independently of other routers. Past 4,096 sets it leaves the absence undecided. Inside a map: item to child, child output to `childOutputSchema`, and that to a collect's items. A map over no items passes all three, so they are lint errors only. `DAG_INPUT` edges need the registration's `inputSchema`, which only lint has.

**An incompatible answer needs a value to show for it.** A refinement on the producer may rule out the refused value, and an earlier union option may take it and return it changed. Both turn "some" into `unknown`. A property test generates schema pairs and finds, for each incompatible answer, a produced value that the consumer refuses.

## Consequences

- `fugue lint` reports how many edges it could and could not decide, as `edgeSchemas`.
- `fugue compose` treats the error as repairable and sends it back to the model.
- A DAG with an edge no value can cross now fails at boot. That includes one on a conditional branch that has not been taken yet, and a one-branch `defineDiamond` whose join expects a keyed object: a single source delivers its bare output.
- The check reads Zod's internal definitions (`_zod.def`), as the behaviour manifest does. A definition type it does not know is `unknown`. A new option on a type it does know would be ignored and could give a wrong answer, a refusal included, so a Zod upgrade needs the reader table and its tests reviewed.
- It judges values as the node returned them. A durable resume reads outputs back from JSON, where a date is a string; that is a property of the checkpoint, not of the edge.
- It takes every value to be in its schema's output form. The runtime parses what a node returns, but an `approve-with-edit` is only validated and then delivered as the reviewer wrote it, so an edit that leaves out a defaulted key can reach a consumer the check called compatible.

## Related

[ADR-0017](0017-derive-deps-from-edges.md), [ADR-0116](0116-one-behaviour-manifest-decides-what-a-changed-dag-may-resume.md). Issue #107.
