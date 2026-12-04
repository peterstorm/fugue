// Live e2e DAG: a human-review gate, then a Dataverse read through
// `dynamics:read`. With the catalog making `dynamics:read` delegated, the run
// establishes the user's delegation at start, parks at the gate holding only
// the sealed custody record, and after approval redeems that custody for the
// read, which runs with the delegating user's own Dataverse rights.

import { createHumanReviewNode, defineLinearDag } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { DynamicsQuerySchema, readAccountsNode } from "../../../dynamics-read.js";

const review = createHumanReviewNode({
  id: "review",
  schema: DynamicsQuerySchema,
  prompt: "Approve the e2e agent reading Dataverse on your behalf?",
});

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-dynamics-review", nodes: [review, readAccountsNode()] }),
  inputSchema: DynamicsQuerySchema,
  meta: { description: "Live e2e: human review, then a delegated Dataverse read.", version: "1.0.0" },
};

export default registration;
