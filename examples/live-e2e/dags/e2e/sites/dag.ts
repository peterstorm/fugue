// Live e2e DAG: one node reads a SharePoint site through the brokered
// `msgraph:sites.read` capability. Its credential comes from the full identity
// chain: the realm mints the agent's assertion and Entra exchanges it for the
// agent's own Graph token (or, when the catalog makes the capability
// delegated, redeems the user's custody). A tenant without SharePoint answers
// the read with a Graph refusal; the acquisition before it is what the test proves.

import { defineLinearDag } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { readSiteNode, SiteQuerySchema } from "../../../sites-read.js";

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-sites", nodes: [readSiteNode()] }),
  inputSchema: SiteQuerySchema,
  meta: { description: "Live e2e: read a site through msgraph:sites.read.", version: "1.0.0" },
};

export default registration;
