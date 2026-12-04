// Live e2e DAG: one node reads Dataverse accounts through the brokered
// `dynamics:read` capability, as the dynamics agent's own Entra identity. The
// agent's Dataverse application user holds a role that can only read accounts,
// so a successful run returns real rows.

import { z } from "zod";
import { createFetchNode, defineLinearDag, err, nodeId, ok } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { operationOf } from "../../../capability-handle.js";

const InputSchema = z.object({ entity: z.string().min(1), filter: z.string().optional() });
const RowsSchema = z.object({ count: z.number(), names: z.array(z.string()) });

type Query = { readonly entity: string; readonly filter?: string };
type Rows = { readonly rows: readonly Readonly<Record<string, unknown>>[] };

const readAccounts = createFetchNode({
  id: "read-accounts",
  inputSchema: InputSchema,
  outputSchema: RowsSchema,
  requires: ["dynamics:read"] as const,
  fetch: async (input, ctx) => {
    const read = operationOf<Query, Rows>(ctx, "dynamics:read", "read");
    if (read === undefined) return err({ kind: "validation", nodeId: nodeId("read-accounts"), message: "no dynamics:read handle in the node context" });
    const query: Query = input.filter === undefined ? { entity: input.entity } : { entity: input.entity, filter: input.filter };
    const answered = await read(query);
    if (!answered.ok) return answered;
    const names = answered.value.rows.flatMap((row) => (typeof row["name"] === "string" ? [row["name"]] : []));
    return ok({ count: answered.value.rows.length, names });
  },
});

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-dynamics", nodes: [readAccounts] }),
  inputSchema: InputSchema,
  meta: { description: "Live e2e: read Dataverse rows through dynamics:read.", version: "1.0.0" },
};

export default registration;
