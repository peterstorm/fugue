/**
 * The values a token request is built from, each built the way production
 * builds it: an admitted capability through the parsed catalog and the kit's
 * admittedCapabilityIn, its audience through gateAdmitted (the only
 * ResourceAudience builder) and the agent's realm assertion through
 * inspectFederatedAssertion (the only FederatedAssertion builder).
 */

import { base64url } from "../../../domain/base64url.js";
import type { FederatedAssertion, ResourceAudience } from "../../../domain/capability-authority-contract.js";
import { parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { gateAdmitted } from "../../../domain/capability-gate.js";
import { inspectFederatedAssertion } from "../../../domain/federated-assertion.js";
import type { AdmittedCapability } from "../../../domain/run-authority-contract.js";
import { admittedCapabilityIn, unwrap } from "./capability-authority-kit.js";

/** An app-mode Graph capability admitted under `name`. */
export const admittedGraphCapability = (name: string): AdmittedCapability =>
  admittedCapabilityIn(unwrap(parseCapabilityCatalog({ [name]: { authority: "app", resource: "graph" } }), "catalog"), name);

/** msgraph:mail.send as admission admits it (the kit's MAIL_SEND is the catalog key's name). */
export const ADMITTED_MAIL_SEND = admittedGraphCapability("msgraph:mail.send");

/** The audience gateAdmitted derives for ADMITTED_MAIL_SEND. */
export const GRAPH: ResourceAudience = (() => {
  const decision = gateAdmitted(ADMITTED_MAIL_SEND, new Set([ADMITTED_MAIL_SEND.name]), undefined);
  if (decision.kind !== "gated") throw new Error("fixture: expected a gated capability");
  return decision.gated.audience;
})();

const segment = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** The compact JWT the realm mints for the agent and `capability`: the exchange audience and both grants. */
export const realmJwtFor = (capability: AdmittedCapability): string =>
  `${segment({ alg: "RS256" })}.${segment({ aud: "api://AzureADTokenExchange", scope: `entra-exchange ${capability.name}` })}.c2ln`;

/** The agent's realm assertion for `capability`, through the production inspection. */
export const realmAssertionFor = (capability: AdmittedCapability): FederatedAssertion =>
  unwrap(inspectFederatedAssertion(realmJwtFor(capability), capability), "the realm assertion must federate");

/** The realm JWT for ADMITTED_MAIL_SEND. */
export const REALM_JWT = realmJwtFor(ADMITTED_MAIL_SEND);

/** The agent's realm assertion for ADMITTED_MAIL_SEND. */
export const REALM_ASSERTION: FederatedAssertion = realmAssertionFor(ADMITTED_MAIL_SEND);
