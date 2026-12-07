/**
 * The e2e DAGs' SharePoint read node: one `msgraph:sites.read` call for a
 * site, answering its id and title. Shared by the DAG that reads at once
 * (e2e-sites) and the one behind a human-review gate (e2e-sites-review),
 * which the browser app's live check uses to park a delegated run and
 * re-authorize it.
 */

import { z } from "zod";
import { createFetchNode, err, nodeId } from "@fuguejs/framework";
import { operationOf } from "./capability-handle.js";

export const SiteQuerySchema = z.object({ siteId: z.string().min(1) });
const SiteSchema = z.object({ siteId: z.string(), title: z.string() });

export const readSiteNode = () =>
  createFetchNode({
    id: "read-site",
    inputSchema: SiteQuerySchema,
    outputSchema: SiteSchema,
    requires: ["msgraph:sites.read"] as const,
    fetch: async (input, ctx) => {
      const read = operationOf<string, z.infer<typeof SiteSchema>>(ctx, "msgraph:sites.read", "readSite");
      if (read === undefined) return err({ kind: "validation", nodeId: nodeId("read-site"), message: "no msgraph:sites.read handle in the node context" });
      return read(input.siteId);
    },
  });
