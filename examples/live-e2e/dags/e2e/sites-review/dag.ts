// Live e2e DAG: a human-review gate, then a SharePoint read through
// `msgraph:sites.read`. Delegated, the run establishes the user's delegation
// at start, parks at the gate holding only the sealed custody record, and
// redeems it after approval. When the redemption is refused (the user's
// sessions were revoked meanwhile) the run parks awaiting re-authorization,
// and the browser app re-authorizes it from GET /runs/:runId alone.

import { createHumanReviewNode, defineLinearDag } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { readSiteNode, SiteQuerySchema } from "../../../sites-read.js";

const review = createHumanReviewNode({
  id: "review",
  schema: SiteQuerySchema,
  prompt: "Approve the e2e agent reading this SharePoint site on your behalf?",
});

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-sites-review", nodes: [review, readSiteNode()] }),
  inputSchema: SiteQuerySchema,
  meta: { description: "Live e2e: human review, then a delegated SharePoint read.", version: "1.0.0" },
};

export default registration;
