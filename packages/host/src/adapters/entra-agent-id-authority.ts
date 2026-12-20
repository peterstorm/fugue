/**
 * The Entra Agent ID model's EntraAgentAuthority (AD-3, AS-011): one blueprint and
 * one agent identity per agent client (NFR-011: a blueprint issues T1 for any agent
 * identity under it, so no two agents share one).
 *
 * Every grant is two token-endpoint requests, in order:
 *
 *   1. blueprint exchange: client_credentials as the agent's blueprint, presenting
 *      the realm assertion for the agent identity (`fmi_path`), yielding T1;
 *   2. the grant as the agent identity authenticating with T1: client_credentials
 *      (acquireApp), on-behalf-of with offline_access (establishDelegation) or
 *      refresh (redeemDelegation), each delegated grant for exactly its request's
 *      permissions (ADR-0106).
 *
 * A failed exchange ends the grant, so neither user token nor refresh credential
 * leaves unless T1 was issued. T1 is per grant, never kept. No request presents a
 * client secret or certificate (FR-012). A ref of the other model fails closed with
 * no egress.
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

const NOT_AN_AGENT_IDENTITY: AppAcquisitionFault = { kind: "unconfigured", why: "absent", keys: ["ENTRA_AGENT_IDENTITIES"] };

export const createAgentIdAuthority = ({ endpoint }: AgentIdAuthorityDeps): EntraAgentAuthority => {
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
