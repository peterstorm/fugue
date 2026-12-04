// Live e2e DAG: one node reads Dataverse rows through the brokered
// `dynamics:read` capability. Under the code catalog (app mode) it runs as the
// dynamics agent's own Entra identity, whose Dataverse application user can
// only read accounts, so a successful run returns real rows.

import { defineLinearDag } from "@fuguejs/framework";
import type { DagRegistration } from "@fuguejs/host/contract";
import { DynamicsQuerySchema, readAccountsNode } from "../../../dynamics-read.js";

const registration: DagRegistration = {
  dag: defineLinearDag({ id: "e2e-dynamics", nodes: [readAccountsNode()] }),
  inputSchema: DynamicsQuerySchema,
  meta: { description: "Live e2e: read Dataverse rows through dynamics:read.", version: "1.0.0" },
};

export default registration;
