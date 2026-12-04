// Live e2e DAG: one node reads a SharePoint site through the brokered
// `msgraph:sites.read` capability. Its credential comes from the full identity
// chain: the realm mints the agent's assertion and Entra exchanges it for the
// agent's own Graph token (or, when the catalog makes the capability
// delegated, redeems the user's custody). A tenant without SharePoint answers
// the read with a Graph refusal; the acquisition before it is what the test proves.

import { z } from "zod";
import { createFetchNode, defineLinearDag, err, nodeId } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { operationOf } from "../../../capability-handle.js";

const InputSchema = z.object({ siteId: z.string().min(1) });
const SiteSchema = z.object({ siteId: z.string(), title: z.string() });

const readSite = createFetchNode({
  id: "read-site",
  inputSchema: InputSchema,
  outputSchema: SiteSchema,
  requires: ["msgraph:sites.read"] as const,
  fetch: async (input, ctx) => {
    const read = operationOf<string, z.infer<typeof SiteSchema>>(ctx, "msgraph:sites.read", "readSite");
    if (read === undefined) return err({ kind: "validation", nodeId: nodeId("read-site"), message: "no msgraph:sites.read handle in the node context" });
    return read(input.siteId);
  },
});

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-sites", nodes: [readSite] }),
  inputSchema: InputSchema,
  meta: { description: "Live e2e: read a site through msgraph:sites.read.", version: "1.0.0" },
};

export default registration;
