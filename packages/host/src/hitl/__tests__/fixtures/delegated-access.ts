/**
 * The delegating access the HITL suites' delegated runs carry, built as
 * admission builds it: a parsed one-entry catalog declaring the capability
 * delegated on Graph, classifyCapabilities over the run's one requirement,
 * then accessOf. One definition of the catalog → classify → access chain, so
 * each suite states only the requirement (and its own window and initiator).
 */

import type { NodeId } from "@fuguejs/framework";
import { classifyCapabilities, delegableOf, parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { accessOf } from "../../../domain/run-authority.js";
import type { DelegatingAccess } from "../../../domain/run-authority-contract.js";
import { unwrap } from "./identity-generators.js";

/**
 * The delegating access of a run whose one requirement is `capability`, a
 * delegated Graph capability, at `nodeId`: a built-in capability with its
 * standard permissions (ADR-0109), any other with User.Read.
 */
export const delegatedAccessOf = (capability: string, nodeId: NodeId): DelegatingAccess => {
  const catalog = unwrap(parseCapabilityCatalog({ [capability]: { authority: "delegated", resource: "graph", permissions: delegableOf(capability)?.standard ?? ["User.Read"] } }));
  const access = accessOf(unwrap(classifyCapabilities(catalog, [{ nodeId, capability }])));
  if (access.kind !== "delegating") throw new Error(`a delegated capability's access is delegating, not ${access.kind}`);
  return access;
};
