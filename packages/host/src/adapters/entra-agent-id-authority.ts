/**
 * The Entra Agent ID model's EntraAgentAuthority (AD-3, AS-011): one blueprint
 * and one agent identity under it per agent client (NFR-011: a blueprint issues
 * T1 for any agent identity under it, so no two agents share one).
 *
 * Every grant is two requests to the tenant's token endpoint, in order:
 *
 *   1. the blueprint exchange: client_credentials as the agent's own
 *      blueprint, presenting the agent's realm assertion for the agent identity
 *      (`fmi_path`) at the token-exchange scope, yielding T1;
 *   2. the grant itself as the agent identity, authenticating with T1:
 *      client_credentials to `<resource>/.default` (acquireApp), on-behalf-of
 *      the user with offline_access (establishDelegation) or the refresh
 *      (redeemDelegation), each delegated grant for exactly its request's
 *      permissions (ADR-0106).
 *
 * A failed blueprint exchange ends the grant with its fault, so neither the
 * user's token nor the refresh credential leaves unless T1 was issued. T1 is
 * per grant, never kept: it is bound to the one realm assertion it was
 * exchanged for. No request presents a client secret or a certificate (FR-012);
 * the bodies and every fault are entra-token-endpoint.ts's.
 *
 * The tenant, the blueprint and the agent identity all come from the identity
 * ref, which the wiring built from the agent's own entry in the agent-id
 * directory: the blueprint this adapter authenticates as is the one the token
 * cache keys and the audit record names. A ref of the other model was not
 * built from an agent-id directory; it fails closed, with no egress.
 */

import { err, type Result } from "@fuguejs/framework";
import type {
  AppAcquisitionFault,
  EntraAgentAuthority,
  EntraIdentityRef,
  FederatedAssertion,
} from "../domain/capability-authority-contract.js";
import {
  requestClientCredentials,
  requestOnBehalfOf,
  requestRefresh,
  type EntraClient,
  type EntraTokenEndpoint,
} from "./entra-token-endpoint.js";

export type AgentIdAuthorityDeps = {
  readonly endpoint: EntraTokenEndpoint;
};

/** An identity ref with no blueprint: not an agent identity in this deployment's directory. */
const NOT_AN_AGENT_IDENTITY: AppAcquisitionFault = { kind: "unconfigured", why: "absent", keys: ["ENTRA_AGENT_IDENTITIES"] };

export const createAgentIdAuthority = ({ endpoint }: AgentIdAuthorityDeps): EntraAgentAuthority => {
  /**
   * Step 1, the blueprint exchanging the realm assertion for the agent
   * identity's T1, then step 2, `grant` as the agent identity authenticating
   * with T1. A failed exchange is the grant's answer: step 2 is never sent.
   */
  const asAgentIdentity = async <T, E>(
    identity: EntraIdentityRef,
    assertion: FederatedAssertion,
    signal: AbortSignal,
    grant: (client: EntraClient) => Promise<Result<T, E>>,
  ): Promise<Result<T, E | AppAcquisitionFault>> => {
    if (identity.model !== "agent-id") return err(NOT_AN_AGENT_IDENTITY);
    const { tenant, blueprint } = identity;
    const t1 = await requestClientCredentials(
      endpoint,
      { kind: "blueprint-exchange", tenant, blueprint, agentIdentity: identity.identity, assertion },
      signal,
    );
    return t1.ok ? grant({ tenant, clientId: identity.identity, assertion: { kind: "t1", t1: t1.value } }) : t1;
  };

  return {
    acquireApp: (identity, assertion, resource, signal) =>
      asAgentIdentity(identity, assertion, signal, (client) =>
        requestClientCredentials(endpoint, { kind: "resource", client, resource }, signal),
      ),
    establishDelegation: (identity, assertion, user, request, signal) =>
      asAgentIdentity(identity, assertion, signal, (client) => requestOnBehalfOf(endpoint, client, user, request, signal)),
    redeemDelegation: (identity, assertion, refresh, request, signal) =>
      asAgentIdentity(identity, assertion, signal, (client) => requestRefresh(endpoint, client, refresh, request, signal)),
  };
};
