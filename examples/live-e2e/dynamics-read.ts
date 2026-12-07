/**
 * The e2e DAGs' Dataverse read node: one `dynamics:read` call for an entity
 * set (optionally filtered), answering the row count and each row's `name`.
 * Shared by the app-mode DAG (e2e-dynamics) and the delegated one behind a
 * human-review gate (e2e-dynamics-review).
 */

import { z } from "zod";
import { createFetchNode, err, nodeId, ok } from "@fuguejs/framework";
import { operationOf } from "./capability-handle.js";

export const DynamicsQuerySchema = z.object({ entity: z.string().min(1), filter: z.string().optional() });
const RowsSchema = z.object({ count: z.number(), names: z.array(z.string()) });

type Query = { readonly entity: string; readonly filter?: string };
type Rows = { readonly rows: readonly Readonly<Record<string, unknown>>[] };

export const readAccountsNode = () =>
  createFetchNode({
    id: "read-accounts",
    inputSchema: DynamicsQuerySchema,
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
