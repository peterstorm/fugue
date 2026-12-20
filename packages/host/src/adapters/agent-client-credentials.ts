/**
 * Agent client credentials port and its env-map adapter: the Keycloak client an
 * agent acts as, looked up in the parsed `KEYCLOAK_AGENT_CLIENT_CREDENTIALS` map.
 *
 * A miss returns `undefined`, so the leg fails closed with zero egress, never a
 * shared or defaulted secret (FR-004). The credential carries a client secret and
 * must never be logged; log only `clientId` (NFR-014).
 */

import type { AgentClientId } from "../domain/auth.js";
import type { KeycloakClientCredentialConfig } from "../domain/config.js";

/**
 * `clientSecret` must never appear in logs, traces, audit records or errors (NFR-014).
 * Deliberately no `toString`/`toJSON`.
 */
export interface KeycloakClientCredential {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** A miss returns `undefined` (fail-closed, FR-004). */
export type AgentClientCredentials = (agentClientId: AgentClientId) => KeycloakClientCredential | undefined;

export const createAgentClientCredentials = (
  credentialsByAgentClientId: Readonly<Record<string, KeycloakClientCredentialConfig>>,
): AgentClientCredentials => {
  // A frozen copy, so later mutation of the source map cannot change answers.
  const snapshot: Record<string, KeycloakClientCredential> = {};
  for (const [agentClientId, cred] of Object.entries(credentialsByAgentClientId)) {
    snapshot[agentClientId] = Object.freeze({ clientId: cred.clientId, clientSecret: cred.clientSecret });
  }
  Object.freeze(snapshot);

  return (agentClientId: AgentClientId): KeycloakClientCredential | undefined => {
    // Inherited keys such as "constructor" must not resolve.
    if (!Object.prototype.hasOwnProperty.call(snapshot, agentClientId)) return undefined;
    return snapshot[agentClientId];
  };
};
