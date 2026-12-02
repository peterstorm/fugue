/**
 * The values a token request is built from, each built the way production
 * builds it: an admitted capability through the parsed catalog, its audience
 * through gateAdmitted (the only ResourceAudience builder) and the agent's
 * realm assertion through inspectFederatedAssertion.
 */

import { base64url } from "../../../domain/base64url.js";
import type { FederatedAssertion, ResourceAudience } from "../../../domain/capability-authority-contract.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../../../domain/capability-catalog.js";
import { gateAdmitted } from "../../../domain/capability-gate.js";
import { inspectFederatedAssertion } from "../../../domain/federated-assertion.js";
import type { AdmittedCapability } from "../../../domain/run-authority-contract.js";

/** An app-mode Graph capability admitted under `name`. */
export const admittedGraphCapability = (name: string): AdmittedCapability => {
  const catalog = parseCapabilityCatalog({ [name]: { authority: "app", resource: "graph" } });
  const scope = catalog.ok ? catalog.value.get(name) : undefined;
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  return admittedCapabilityOf(scope);
};

export const MAIL_SEND = admittedGraphCapability("msgraph:mail.send");

/** The audience gateAdmitted derives for MAIL_SEND. */
export const GRAPH: ResourceAudience = (() => {
  const decision = gateAdmitted(MAIL_SEND, new Set([MAIL_SEND.name]), undefined);
  if (decision.kind !== "gated") throw new Error("fixture: expected a gated capability");
  return decision.gated.audience;
})();

const segment = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** The compact JWT the realm mints for the agent and MAIL_SEND: the exchange audience and both grants. */
export const REALM_JWT = `${segment({ alg: "RS256" })}.${segment({ aud: "api://AzureADTokenExchange", scope: `entra-exchange ${MAIL_SEND.name}` })}.c2ln`;

/** The agent's realm assertion for MAIL_SEND, through the production inspection. */
export const REALM_ASSERTION: FederatedAssertion = (() => {
  const inspected = inspectFederatedAssertion(REALM_JWT, MAIL_SEND);
  if (!inspected.ok) throw new Error("fixture: the realm assertion must federate");
  return inspected.value;
})();
