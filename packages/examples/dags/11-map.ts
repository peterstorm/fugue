// Example: runtime-width fan-out via `createMapNode`.
//
// A map is ONE node in the outer DAG whose width comes from an array field of
// its input (`widthFrom`), unlike the static branches of `defineFanOut` and
// `defineDiamond`. Each item runs the child DAG under the root run's authority
// and durable checkpoint store; the reducer receives validated child outputs in
// ascending index order, including `[]` for an empty input array.
//
// A map requires the `checkpointer` capability; the host wires its durable Redis
// adapter, and an embedded caller provides one via `makeNodeContext`.

import { z } from "zod";
import {
  createMapNode,
  createTransformNode,
  defineDag,
  defineLinearDag,
  DAG_INPUT,
  ok,
} from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";

const InputSchema = z.object({ items: z.array(z.number()) });
const DoubledSchema = z.number();

const double = createTransformNode({
  id: "double",
  inputSchema: z.number(),
  outputSchema: DoubledSchema,
  transform: (value) => ok(value * 2),
});

const child = defineLinearDag({ id: "double-item", nodes: [double] });

const fan = createMapNode({
  id: "double-items",
  inputSchema: InputSchema,
  outputSchema: z.array(z.number()),
  widthFrom: "items",
  maxWidth: 75,
  childConcurrency: 4,
  child,
  childOutputSchema: DoubledSchema,
  reduce: (results) => ok([...results]),
});

const dag = defineDag({
  id: "double-items",
  nodes: { "double-items": fan },
  edges: [{ from: DAG_INPUT, to: "double-items" }],
  outputNodeId: "double-items",
});

const registration: DagRegistration = {
  dag,
  inputSchema: InputSchema,
  meta: {
    description: "Map: double every item through one child DAG at runtime width, then reduce in order.",
    version: "1.0.0",
  },
};

export default registration;
