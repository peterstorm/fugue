// Fixture: defineDag accepts it, because each consumer takes some of the values
// it can be sent; `edge-schema-mismatch` must report both edges via runLint.

import { z } from "zod";
import { defineLinearDag, createFetchNode, createTransformNode, ok } from "../../../index.js";

const find = createFetchNode({
  id: "find",
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ hit: z.string().nullable() }),
  fetch: async () => ok({ hit: null }),
});

const use = createTransformNode({
  id: "use",
  inputSchema: z.object({ hit: z.string() }),
  outputSchema: z.object({ length: z.number() }),
  transform: ({ hit }) => ok({ length: hit.length }),
});

export default {
  dag: defineLinearDag({ id: "edge-schema-mismatch", nodes: [find, use] }),
  inputSchema: z.object({ id: z.string().optional() }),
  meta: { description: "Edge schema mismatch fixture", version: "1.0.0" },
};
