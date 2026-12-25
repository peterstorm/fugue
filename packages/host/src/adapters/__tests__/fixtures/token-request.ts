/**
 * The values a token request is built from, each built the way production
 * builds it: an admitted capability through the parsed catalog and the kit's
 * admittedCapabilityIn, its audience through gateAdmitted (the only
 * ResourceAudience builder) and the agent's realm assertion through
 * inspectFederatedAssertion (the only FederatedAssertion builder).
 *
 * jwtOf is the adapter tests' one compact-JWT builder: the realm assertion's
 * wire shape (the exchange audience and the `entra-exchange <capability>`
 * scope) is written once, in realmJwtFor, over it.
 */

import { base64url } from "../../../domain/base64url.js";
import type { DelegatedRequest, FederatedAssertion, ResourceAudience } from "../../../domain/capability-authority-contract.js";
import { parseCapabilityCatalog, parseDelegatedPermissions } from "../../../domain/capability-catalog.js";
import { gateAdmitted } from "../../../domain/capability-gate.js";
import { inspectFederatedAssertion } from "../../../domain/federated-assertion.js";
import type { AdmittedCapability, DelegatedPermissions } from "../../../domain/run-authority-contract.js";
import type { NonEmptyArray } from "../../../domain/primitives.js";
import { admittedCapabilityIn, MAIL_SEND, unwrap } from "./capability-authority-kit.js";

/** An app-mode Graph capability admitted under `name`. */
export const admittedGraphCapability = (name: string): AdmittedCapability =>
  admittedCapabilityIn(unwrap(parseCapabilityCatalog({ [name]: { authority: "app", resource: "graph" } }), "catalog"), name);

export const ADMITTED_MAIL_SEND = admittedGraphCapability(MAIL_SEND);

/** The audience gateAdmitted derives for ADMITTED_MAIL_SEND. */
export const GRAPH: ResourceAudience = (() => {
  const decision = gateAdmitted(ADMITTED_MAIL_SEND, new Set([ADMITTED_MAIL_SEND.name]), undefined);
  if (decision.kind !== "gated") throw new Error("fixture: expected a gated capability");
  return decision.gated.audience;
})();

/** Delegated permissions through the production parser (sorted, without repeats). */
export const permissionsOf = (...names: NonEmptyArray<string>): DelegatedPermissions =>
  unwrap(parseDelegatedPermissions(names), "delegated permissions");

/**
 * A delegated request at GRAPH for two permissions, given out of canonical
 * order: the request carries them as `Mail.Send Sites.Read.All`.
 */
export const DELEGATED_GRAPH: DelegatedRequest = { audience: GRAPH, permissions: permissionsOf("Sites.Read.All", "Mail.Send") };

/** DELEGATED_GRAPH's permissions as the token endpoint's `scope` names them, in canonical order. */
export const DELEGATED_GRAPH_SCOPE = "https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Sites.Read.All";

/** The audience a realm assertion carries for Entra's token exchange. */
export const EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";

const segment = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));

/**
 * A compact JWT over `claims`. Its signature segment is opaque to inspection,
 * so a test may plant a sentinel there (any base64url-alphabet string) to
 * prove the token never leaks.
 */
export const jwtOf = (claims: unknown, signature = "c2lnbmF0dXJl"): string => `${segment({ alg: "RS256", typ: "JWT" })}.${segment(claims)}.${signature}`;

/** The compact JWT the realm mints for the agent and `capability`: the exchange audience and both grants. */
export const realmJwtFor = (capability: AdmittedCapability, signature?: string): string =>
  jwtOf({ aud: EXCHANGE_AUDIENCE, scope: `entra-exchange ${capability.name}` }, signature);

/** The agent's realm assertion for `capability`, through the production inspection; `signature` as jwtOf's. */
export const realmAssertionFor = (capability: AdmittedCapability, signature?: string): FederatedAssertion =>
  unwrap(inspectFederatedAssertion(realmJwtFor(capability, signature), capability), "the realm assertion must federate");

/** The realm JWT for ADMITTED_MAIL_SEND. */
export const REALM_JWT = realmJwtFor(ADMITTED_MAIL_SEND);

/** The agent's realm assertion for ADMITTED_MAIL_SEND. */
export const REALM_ASSERTION: FederatedAssertion = realmAssertionFor(ADMITTED_MAIL_SEND);
