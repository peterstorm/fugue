/**
 * Test-only capability values built the way production builds them: an
 * admitted capability through a parsed one-entry catalog and
 * admittedCapabilityOf, so no test forges the AdmittedCapability brand, and
 * assigned scopes through the agent-client and capability-name parsers.
 */

import { admittedCapabilityOf, parseCapabilityName, type AssignedScopes } from "../../capability-catalog.js";
import type { AdmittedCapability, AuthorityMode, CapabilityResource } from "../../run-authority-contract.js";
import { agentClientIdOf, catalogScope, unwrap } from "../fixtures.js";

/** `name` admitted under `authority` against `resource`; a name the catalog parser refuses fails the fixture with its fault. */
export const admitted = (name: string, authority: AuthorityMode = "app", resource: CapabilityResource = "graph"): AdmittedCapability =>
  admittedCapabilityOf(catalogScope(name, authority, resource));

/**
 * AGENT_CLIENT_SCOPES as the host config hands it over: every key through
 * parseAgentClientId, every name through parseCapabilityName. A key or a name
 * either parser refuses fails the fixture with its fault.
 */
export const assignedScopesOf = (raw: Readonly<Record<string, readonly string[]>>): AssignedScopes =>
  Object.fromEntries(
    Object.entries(raw).map(([agent, names]) => [agentClientIdOf(agent), names.map((name) => unwrap(parseCapabilityName(name)))]),
  );
